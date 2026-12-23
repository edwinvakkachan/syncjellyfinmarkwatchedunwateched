
import "dotenv/config";
import axios from "axios";
import { MongoClient } from "mongodb";
import path from "node:path";

// ============================================================
// CONFIGURATION
// ============================================================

const {
    MONGODB_URI,
    MONGODB_DATABASE = "tubearchivist",
    JELLYFIN_URL,
    JELLYFIN_API_KEY,
    JELLYFIN_SYNC_USERS = "",
    JELLYFIN_RESET_IDS = ""
} = process.env;

const DRY_RUN = process.env.JELLYFIN_DRY_RUN !== "false";
const PAGE_SIZE = 200;
const REQUEST_DELAY_MS = 100;

const ALLOWED_USER_NAMES = JELLYFIN_SYNC_USERS
    .split(",")
    .map(value => value.trim().toLowerCase())
    .filter(Boolean);

const MANUAL_RESET_IDS = JELLYFIN_RESET_IDS
    .split(",")
    .map(value => value.trim())
    .filter(value => /^[A-Za-z0-9_-]{11}$/.test(value));

// ============================================================
// LOGGER / HELPERS
// ============================================================

function log(message, level = "INFO") {
    const timestamp = new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Kolkata",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hourCycle: "h23"
    }).format(new Date());

    console.log(`${timestamp} IST [${level}] ${message}`);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function getErrorMessage(error) {
    const message = (
        error.response?.data?.Message ||
        error.response?.data?.message ||
        error.response?.data?.Error ||
        error.message
    );

    // Error responses can include request details; never let the API key reach logs.
    return JELLYFIN_API_KEY
        ? String(message).split(JELLYFIN_API_KEY).join("[REDACTED]")
        : String(message);
}

// Jellyfin file paths can use Windows or POSIX separators.
function extractYouTubeId(filePath) {
    if (!filePath) return null;

    const normalized = String(filePath).replace(/\\/g, "/");
    const filename = path.posix.basename(normalized);
    const id = filename.replace(/\.[^.]+$/, "");

    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}

// ============================================================
// JELLYFIN API
// ============================================================

const jellyfinApi = axios.create({
    baseURL: JELLYFIN_URL ? JELLYFIN_URL.replace(/\/+$/, "") : undefined,
    timeout: 30000,
    headers: {
        Authorization: `MediaBrowser Token="${JELLYFIN_API_KEY || ""}"`,
        Accept: "application/json"
    }
});

// ============================================================
// MONGODB
// ============================================================

let mongoClient;
let inventory;

async function connectDatabase() {
    mongoClient = new MongoClient(MONGODB_URI);
    await mongoClient.connect();

    inventory = mongoClient
        .db(MONGODB_DATABASE)
        .collection("video_inventory");

    log(`MongoDB connected: ${MONGODB_DATABASE}.video_inventory`);
}

// ============================================================
// GET SELECTED JELLYFIN USERS
// ============================================================

async function getJellyfinUsers() {
    const response = await jellyfinApi.get("/Users");
    let users = Array.isArray(response.data) ? response.data : [];

    if (ALLOWED_USER_NAMES.length) {
        users = users.filter(user =>
            ALLOWED_USER_NAMES.includes(String(user.Name || "").toLowerCase())
        );

        const foundNames = users.map(user =>
            String(user.Name || "").toLowerCase()
        );

        const missing = ALLOWED_USER_NAMES.filter(
            name => !foundNames.includes(name)
        );

        if (missing.length) {
            throw new Error(
                `Configured Jellyfin users not found: ${missing.join(", ")}`
            );
        }
    }

    if (!users.length) {
        throw new Error("No Jellyfin users selected. Set JELLYFIN_SYNC_USERS.");
    }

    return users;
}

// ============================================================
// GET ALL VIDEO ITEMS FOR ONE USER (PAGINATION)
// ============================================================

async function getUserVideoInventory(user) {
    const videoMap = new Map();
    let startIndex = 0;
    let totalRecordCount = null;

    while (true) {
        const response = await jellyfinApi.get(
            `/Users/${encodeURIComponent(user.Id)}/Items`,
            {
                params: {
                    Recursive: true,
                    MediaTypes: "Video",
                    Fields: "Path",
                    EnableUserData: true,
                    EnableTotalRecordCount: true,
                    StartIndex: startIndex,
                    Limit: PAGE_SIZE
                }
            }
        );

        const data = response.data || {};
        const items = Array.isArray(data.Items) ? data.Items : [];

        totalRecordCount = data.TotalRecordCount ?? totalRecordCount;

        for (const item of items) {
            const youtubeId = extractYouTubeId(item.Path);
            if (!youtubeId) continue;

            if (!videoMap.has(youtubeId)) {
                videoMap.set(youtubeId, []);
            }

            videoMap.get(youtubeId).push(item);
        }

        log(`${user.Name}: fetched ${items.length} items at offset ${startIndex}`);

        startIndex += items.length;

        if (items.length === 0) break;
        if (totalRecordCount !== null && startIndex >= totalRecordCount) break;
        if (items.length < PAGE_SIZE) break;
    }

    log(`${user.Name}: indexed ${videoMap.size} YouTube-ID filenames`);
    return videoMap;
}

// ============================================================
// RESET WATCHED STATUS FOR ONE JELLYFIN ITEM
// ============================================================

async function resetJellyfinItem(user, item) {
    const played = item.UserData?.Played;

    if (typeof played !== "boolean") {
        throw new Error(
            `Jellyfin did not return UserData.Played for "${item.Name}" (${item.Id}).`
        );
    }

    if (!played) {
        log(`Already unwatched: ${item.Name} [${user.Name}]`);
        return "already_unwatched";
    }

    if (DRY_RUN) {
        log(`[DRY RUN] Would reset: ${item.Name} [${user.Name}]`);
        return "dry_run";
    }

    await jellyfinApi.delete(
        `/Users/${encodeURIComponent(user.Id)}/PlayedItems/${encodeURIComponent(item.Id)}`
    );

    log(`RESET SUCCESS: ${item.Name} [${user.Name}]`);
    return "reset";
}

// ============================================================
// FIND PENDING VIDEOS
// Supports canonical, legacy and explicit manual reset IDs.
// ============================================================

async function getPendingVideos() {
    const conditions = [
        {
            "sync.jellyfinResetStatus": {
                $in: ["pending", "partial"]
            }
        },
        {
            "sync.watchedResetStatus": "pending"
        }
    ];

    if (MANUAL_RESET_IDS.length) {
        conditions.push({
            youtubeId: { $in: MANUAL_RESET_IDS },
            "sync.jellyfinResetStatus": { $ne: "completed" }
        });
    }

    return inventory.find({
        "tubeArchivist.present": true,
        $or: conditions
    }).toArray();
}

// ============================================================
// PROCESS ONE VIDEO FOR ALL SELECTED USERS
// ============================================================

async function processPendingVideo(video, users, userVideoMaps) {
    const youtubeId = video.youtubeId;
    const version = Number(video.downloadVersion || 1);

    log(`Processing YouTube ID: ${youtubeId}, version ${version}`);

    // Only reuse successful-user history if it belongs to this download.
    const previousVersion = Number(video.sync?.jellyfinResetVersion || 0);
    const sameVersion = previousVersion === version;

    const successfulUsers = new Set(
        sameVersion ? (video.sync?.jellyfinResetUsers || []) : []
    );

    // Do not carry old Jellyfin item IDs across a re-download/version change.
    const allItemIds = new Set(
        sameVersion ? (video.jellyfin?.itemIds || []) : []
    );

    let failedUsers = 0;
    let matchedUsers = 0;

    for (const user of users) {
        if (successfulUsers.has(user.Id)) {
            log(`Already processed for ${user.Name}, version ${version}`);
            continue;
        }

        const items = userVideoMaps.get(user.Id)?.get(youtubeId) || [];

        if (items.length === 0) {
            failedUsers++;
            log(
                `No Jellyfin filename match for ${youtubeId} in user ${user.Name}`,
                "WARN"
            );
            continue;
        }

        matchedUsers++;

        try {
            for (const item of items) {
                await resetJellyfinItem(user, item);
                allItemIds.add(item.Id);
                await sleep(REQUEST_DELAY_MS);
            }

            if (DRY_RUN) continue;

            successfulUsers.add(user.Id);

            // Save progress after each user so a later failure does not
            // repeat successful users on the next run.
            await inventory.updateOne(
                { youtubeId, downloadVersion: version },
                {
                    $set: {
                        "jellyfin.present": true,
                        "jellyfin.itemIds": [...allItemIds],
                        "sync.jellyfinResetUsers": [...successfulUsers],
                        "sync.jellyfinResetVersion": version,
                        "sync.jellyfinLastAttempt": new Date(),
                        updatedAt: new Date()
                    }
                }
            );

        } catch (error) {
            failedUsers++;
            log(`Reset failed for ${user.Name}: ${getErrorMessage(error)}`, "ERROR");
        }
    }

    if (DRY_RUN) {
        log(
            `[DRY RUN] ${youtubeId}: matched users=${matchedUsers}, missing/failed users=${failedUsers}`
        );
        return "dry_run";
    }

    if (
        matchedUsers === 0 ||
        failedUsers > 0 ||
        successfulUsers.size !== users.length
    ) {
        await inventory.updateOne(
            { youtubeId, downloadVersion: version },
            {
                $set: {
                    "sync.jellyfinResetStatus": "partial",
                    "sync.jellyfinResetVersion": version,
                    "sync.jellyfinLastAttempt": new Date(),
                    updatedAt: new Date()
                },
                $inc: {
                    "sync.jellyfinRetryCount": 1
                }
            }
        );

        log(`Jellyfin reset incomplete: ${youtubeId}`, "WARN");
        return "partial";
    }

    // Jellyfin is complete. Queue TubeArchivist independently.
    await inventory.updateOne(
        { youtubeId, downloadVersion: version },
        {
            $set: {
                "jellyfin.present": true,
                "jellyfin.itemIds": [...allItemIds],
                "sync.jellyfinResetStatus": "completed",
                "sync.jellyfinResetUsers": [...successfulUsers],
                "sync.jellyfinResetVersion": version,
                "sync.jellyfinResetAt": new Date(),
                "sync.tubeArchivistResetStatus": "pending",
                updatedAt: new Date()
            },
            $unset: {
                "sync.watchedResetStatus": ""
            }
        }
    );

    log(`Jellyfin completed: ${youtubeId}`);
    log(`TubeArchivist reset queued: ${youtubeId}`);

    return "completed";
}

// ============================================================
// MAIN SYNCHRONIZATION
// ============================================================

export async function syncJellyfinWatchedStatus() {
    const summary = {
        pending: 0,
        completed: 0,
        partial: 0,
        dryRun: 0,
        failed: 0
    };

    log("Starting Jellyfin watched-status synchronization");
    log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"}`);

    const pendingVideos = await getPendingVideos();
    summary.pending = pendingVideos.length;

    log(`Pending inventory videos: ${pendingVideos.length}`);

    if (pendingVideos.length === 0) {
        log("No pending videos");
        return summary;
    }

    const users = await getJellyfinUsers();
    log(`Selected users: ${users.map(user => user.Name).join(", ")}`);

    // Scan each selected user's Jellyfin library once per run.
    const userVideoMaps = new Map();

    for (const user of users) {
        const videoMap = await getUserVideoInventory(user);
        userVideoMaps.set(user.Id, videoMap);
    }

    for (const video of pendingVideos) {
        try {
            const result = await processPendingVideo(
                video,
                users,
                userVideoMaps
            );

            if (result === "completed") summary.completed++;
            else if (result === "partial") summary.partial++;
            else summary.dryRun++;

        } catch (error) {
            summary.failed++;
            log(`Failed ${video.youtubeId}: ${getErrorMessage(error)}`, "ERROR");
        }
    }

    log("---------------------------------------------");
    log("JELLYFIN RESET SUMMARY");
    log(`Pending: ${summary.pending}`);
    log(`Completed: ${summary.completed}`);
    log(`Partial: ${summary.partial}`);
    log(`Dry run: ${summary.dryRun}`);
    log(`Failed: ${summary.failed}`);
    log("---------------------------------------------");

    return summary;
}

// ============================================================
// EXECUTION
// ============================================================

async function main() {
    try {
        if (!MONGODB_URI || !JELLYFIN_URL || !JELLYFIN_API_KEY) {
            throw new Error(
                "Missing MONGODB_URI, JELLYFIN_URL or JELLYFIN_API_KEY"
            );
        }

        await connectDatabase();
        await syncJellyfinWatchedStatus();
process.exitCode = 0;
    } catch (error) {
        log(getErrorMessage(error), "FATAL");
        process.exitCode = 1;

    } finally {
        if (mongoClient) {
            await mongoClient.close();
        }
    }
}

main();
