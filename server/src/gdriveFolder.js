import path from "node:path";

export const AUDIO_EXTENSIONS = new Set([
    ".mp3",
    ".wav",
    ".flac",
    ".ogg",
    ".m4a",
    ".aac",
    ".aiff",
    ".aif",
    ".opus",
    ".wma",
    ".webm",
]);

export const VIDEO_EXTENSIONS = new Set([".mp4", ".mov", ".m4v", ".mkv"]);

const COURSE_CODE_REGEX = /(?:^|[^a-z0-9])(COD|VA|CS|ARCH|IND|DES|COM)[\s._-]?(\d{3})(?:[^a-z0-9]|$)/gi;
const COURSE_TOKEN_PAIR_REGEX = /^(COD|VA|CS|ARCH|IND|DES|COM)(\d{3})$/i;
const COURSE_DEPT_SET = new Set(["cod", "va", "cs", "arch", "ind", "des", "com"]);
const ACRONYM_TOKENS = new Set(["COD", "VA", "CS", "ARCH", "IND", "DES", "COM", "CW", "CW1", "CW2", "HW", "MP3", "WAV"]);
const ORDINAL_TOKEN_REGEX = /^(\d+)(ST|ND|RD|TH)$/i;
const METADATA_WORD_REGEX =
    /^(?:assignment|assingment|assigment|assign|assgn|assg|asgn|asg|hw|cw|week|wk|w|project|proj|task|exercise|ex|lab|part|pt|ver|v|take|draft|final|mix|master|edit|rev|sound|sounddesign|design|audio|track|composition|reapercomposition|reaper|soundscape|concrete|musique|music|pure|tone|puretone|recording|field|environmental|texture|fundamentals|with|without|noises|noise)\d*$/;
const SHORT_MONTHS = {
    jan: 1,
    feb: 2,
    mar: 3,
    apr: 4,
    may: 5,
    jun: 6,
    jul: 7,
    aug: 8,
    sep: 9,
    sept: 9,
    oct: 10,
    nov: 11,
    dec: 12,
};

const NAMED_HTML_ENTITIES = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
};

/**
 * Normalize Turkish-specific characters before NFKD diacritic stripping.
 */
function foldTurkishAndDiacritics(input) {
    return String(input || "")
        .normalize("NFC")
        .replace(/[ıİ]/g, "i")
        .replace(/[ğĞ]/g, "g")
        .replace(/[şŞ]/g, "s")
        .replace(/[öÖ]/g, "o")
        .replace(/[üÜ]/g, "u")
        .replace(/[çÇ]/g, "c")
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/g, "");
}

function foldSearch(input) {
    return foldTurkishAndDiacritics(input).toLowerCase();
}

function splitCamelCase(str) {
    return String(str || "")
        .normalize("NFC")
        .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
        .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2");
}

function isMetadataToken(tokens, idx) {
    const folded = foldSearch(tokens[idx]);
    if (!folded) return true;
    if (/^(?:cod|va|cs|arch|ind|des|com)\d{3}$/.test(folded)) return true;
    if (COURSE_DEPT_SET.has(folded) && idx + 1 < tokens.length && /^\d{3}$/.test(tokens[idx + 1])) {
        return true;
    }
    if (/^\d{3}$/.test(folded) && idx > 0 && COURSE_DEPT_SET.has(foldSearch(tokens[idx - 1]))) {
        return true;
    }
    if (/^s\d{5,7}$/.test(folded)) return true;
    if (/^\d+(?:st|nd|rd|th)?$/.test(folded)) return true;
    return METADATA_WORD_REGEX.test(folded);
}

function tokenizeSegment(rawSegment) {
    return splitCamelCase(rawSegment)
        .replace(/[_\-.()]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .split(" ")
        .filter(Boolean);
}

function formatPersonWord(word) {
    const clean = String(word || "").trim();
    if (!clean) return "";
    const hasUpper = /\p{Lu}/u.test(clean);
    const hasLower = /\p{Ll}/u.test(clean);
    if (hasUpper && hasLower) {
        return clean;
    }
    return clean.charAt(0).toLocaleUpperCase("tr-TR") + clean.slice(1).toLocaleLowerCase("tr-TR");
}

function formatPersonName(raw) {
    return String(raw || "")
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .map(formatPersonWord)
        .join(" ");
}

/**
 * Extract a probable student name from a flat-folder audio filename.
 * Returns "" if no reliable name tokens exist.
 */
export function extractArtistFromFilename(filename, { rootFolderTitle: _rootFolderTitle = "" } = {}) {
    const rawStr = String(filename || "").normalize("NFC").trim();
    const ext = path.extname(rawStr);
    const rawBase = ext ? rawStr.slice(0, -ext.length).trim() : rawStr;
    if (!rawBase) return "";

    const hasDelimiters = /[-_.]/.test(rawBase);

    if (hasDelimiters) {
        const rawSegments = rawBase
            .split(/\s*[-_.]+\s*/)
            .map((s) => s.replace(/[()]+/g, " ").replace(/\s+/g, " ").trim())
            .filter(Boolean);

        const classified = rawSegments.map((seg) => {
            const tokens = tokenizeSegment(seg);
            return {
                raw: seg,
                tokens,
                isMeta: tokens.length === 0 || tokens.every((_, idx) => isMetadataToken(tokens, idx)),
            };
        });

        for (let i = 0; i < classified.length; i++) {
            const item = classified[i];
            if (item.isMeta) continue;

            // Trim leading/trailing metadata tokens from a multi-word segment
            const trimmedTokens = [...item.tokens];
            while (trimmedTokens.length > 0 && isMetadataToken(trimmedTokens, 0)) {
                trimmedTokens.shift();
            }
            while (trimmedTokens.length > 0 && isMetadataToken(trimmedTokens, trimmedTokens.length - 1)) {
                trimmedTokens.pop();
            }

            if (trimmedTokens.length >= 2) {
                const candidate = trimmedTokens.length > 4 ? trimmedTokens.slice(0, 2) : trimmedTokens;
                return formatPersonName(candidate.join(" "));
            }

            if (trimmedTokens.length === 1) {
                const group = [trimmedTokens[0]];
                let j = i + 1;
                while (j < classified.length && !classified[j].isMeta && group.length < 3) {
                    const nextTokens = classified[j].tokens.filter((t, idx) => !isMetadataToken(classified[j].tokens, idx));
                    if (nextTokens.length === 1) {
                        group.push(nextTokens[0]);
                        j++;
                    } else {
                        break;
                    }
                }
                return formatPersonName(group.join(" "));
            }
        }

        return "";
    }

    const tokens = tokenizeSegment(rawBase);
    if (tokens.length === 0) return "";

    const metaFlags = tokens.map((_, idx) => isMetadataToken(tokens, idx));
    const hasAnyMeta = metaFlags.some(Boolean);

    if (!hasAnyMeta) {
        const takeCount = tokens.length >= 4 ? 2 : tokens.length;
        return formatPersonName(tokens.slice(0, takeCount).join(" "));
    }

    let bestSpan = [];
    let currentSpan = [];
    for (let i = 0; i < tokens.length; i++) {
        if (!metaFlags[i]) {
            currentSpan.push(tokens[i]);
        } else {
            if (currentSpan.length > bestSpan.length) {
                bestSpan = currentSpan;
            }
            currentSpan = [];
        }
    }
    if (currentSpan.length > bestSpan.length) {
        bestSpan = currentSpan;
    }

    if (bestSpan.length === 0) return "";
    return formatPersonName(bestSpan.slice(0, 4).join(" "));
}

/**
 * Extract a Google Drive folder ID from a Drive folder URL or raw ID.
 * Rejects non-Google-Drive hosts to prevent SSRF.
 */
export function extractGDriveFolderId(rawInput) {
    if (!rawInput || typeof rawInput !== "string") return null;
    const trimmed = rawInput.trim();
    if (/^[\w-]{10,}$/.test(trimmed)) {
        return trimmed;
    }

    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch {
        return null;
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
        return null;
    }

    const host = parsed.hostname.toLowerCase();
    if (host !== "drive.google.com") {
        return null;
    }

    const folderMatch = parsed.pathname.match(/^\/drive\/(?:u\/\d+\/)?folders\/([\w-]+)/);
    if (folderMatch) {
        return folderMatch[1];
    }

    const idParam = parsed.searchParams.get("id");
    if (idParam && /^[\w-]{10,}$/.test(idParam)) {
        return idParam;
    }

    return null;
}

/**
 * Turn an artist name into a deterministic email local-part slug.
 */
export function slugifyArtist(name) {
    return (
        foldTurkishAndDiacritics(name)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, ".")
            .replace(/^\.+|\.+$/g, "") || "student"
    );
}

/**
 * Clean a Moodle assignment folder name like "Asli Yankaya_24750_assignsubmission_file_"
 * down to "Asli Yankaya".
 */
export function trimStudentFolderName(rawName) {
    let cleaned = String(rawName || "").normalize("NFC").trim();
    cleaned = cleaned.replace(/_\d+_assignsubmission_file_.*$/i, "");
    cleaned = cleaned.replace(/_assignsubmission_.*$/i, "");
    cleaned = cleaned.replace(/[_-]+$/g, "").replace(/\s+/g, " ").trim();
    return cleaned;
}

/**
 * Return true for dotfiles, macOS resource forks (._*), __MACOSX, Thumbs.db, desktop.ini.
 */
export function isHiddenOrSystemEntry(name) {
    const normalized = String(name || "").normalize("NFC").trim();
    if (!normalized) return true;
    const base = path.posix.basename(normalized.replace(/\\/g, "/"));
    if (!base) return true;
    if (base.startsWith(".")) return true;
    const lower = base.toLowerCase();
    return lower === "__macosx" || lower === "thumbs.db" || lower === "desktop.ini";
}

/**
 * Return true when filename has a supported audio extension.
 */
export function isSupportedAudioFilename(name) {
    const ext = path.extname(String(name || "").trim()).toLowerCase();
    return AUDIO_EXTENSIONS.has(ext);
}

/**
 * Return true when filename has a supported video extension.
 */
export function isSupportedVideoFilename(name) {
    const ext = path.extname(String(name || "").trim()).toLowerCase();
    return VIDEO_EXTENSIONS.has(ext);
}

/**
 * Classify a supported media filename as "audio" | "video" | null.
 */
export function getSupportedMediaType(name) {
    if (isSupportedVideoFilename(name)) return "video";
    if (isSupportedAudioFilename(name)) return "audio";
    return null;
}

function makeParsedDate(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
        return null;
    }
    if (month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
    }
    const check = new Date(Date.UTC(year, month - 1, day));
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
    ) {
        return null;
    }
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    const isoDate = `${year}-${mm}-${dd}`;
    return {
        year,
        isoDate,
        sqlDateTime: `${isoDate} 12:00:00`,
    };
}

/**
 * Parse Google Drive embeddedfolderview en-US modified date strings such as:
 * "10/19/20", "10/19/2020", "Oct 19", "Oct 19, 2020", or "2:15 PM".
 */
export function parseDriveDate(rawDateStr, now = new Date()) {
    const raw = String(rawDateStr || "").trim();
    if (!raw) return null;

    const slashMatch = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(raw);
    if (slashMatch) {
        const month = Number(slashMatch[1]);
        const day = Number(slashMatch[2]);
        let year = Number(slashMatch[3]);
        if (slashMatch[3].length === 2) {
            year = year < 70 ? 2000 + year : 1900 + year;
        }
        return makeParsedDate(year, month, day);
    }

    const monthMatch = /^([A-Za-z]{3,4})\s+(\d{1,2})(?:,\s*(\d{4}))?$/.exec(raw);
    if (monthMatch) {
        const month = SHORT_MONTHS[monthMatch[1].toLowerCase()];
        const day = Number(monthMatch[2]);
        const year = monthMatch[3] ? Number(monthMatch[3]) : now.getUTCFullYear();
        if (month) {
            return makeParsedDate(year, month, day);
        }
    }

    if (/^\d{1,2}:\d{2}\s*(?:AM|PM)$/i.test(raw)) {
        return makeParsedDate(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
    }

    return null;
}

/**
 * Extract course codes (e.g. "COD 323", "VA 335") from a filename or folder name.
 */
export function extractCourseCodes(text) {
    const normalized = String(text || "").normalize("NFC");
    const seen = new Set();
    const codes = [];
    COURSE_CODE_REGEX.lastIndex = 0;
    let match;
    while ((match = COURSE_CODE_REGEX.exec(normalized)) !== null) {
        const code = `${match[1].toUpperCase()} ${match[2]}`;
        if (!seen.has(code)) {
            seen.add(code);
            codes.push(code);
        }
    }
    return codes;
}

function buildRootFallbackTitle(rootFolderTitle) {
    const cleaned = String(rootFolderTitle || "")
        .normalize("NFC")
        .replace(/-\d+$/g, "")
        .replace(/\.([A-Z])\b/g, "")
        .replace(/[_-]+/g, " ")
        .replace(COURSE_CODE_REGEX, (full, dept, num) => full.replace(`${dept}${num}`, `${dept.toUpperCase()} ${num}`))
        .replace(/\s+/g, " ")
        .trim();
    if (!cleaned) return "";
    return cleaned.slice(0, 120);
}

function formatTitleToken(token) {
    const upper = token.toUpperCase();
    if (ACRONYM_TOKENS.has(upper)) return upper;

    const ord = ORDINAL_TOKEN_REGEX.exec(token);
    if (ord) {
        return `${ord[1]}${ord[2].toLowerCase()}`;
    }

    if (/^\d+$/.test(token)) {
        return token;
    }

    return token.charAt(0).toUpperCase() + token.slice(1).toLowerCase();
}

/**
 * Derive a clean track title from a student audio filename.
 */
export function cleanTrackTitle(filename, { artistName = "", rootFolderTitle = "" } = {}) {
    const rawStr = String(filename || "").normalize("NFC").trim();
    const ext = path.extname(rawStr);
    const rawBase = ext ? rawStr.slice(0, -ext.length) : rawStr;

    let working = splitCamelCase(rawBase)
        .replace(/[_\-.()]+/g, " ")
        .replace(/\bS\d{5,7}\b/gi, " ")
        .replace(/\s+/g, " ")
        .trim();

    // Build folded artist words & concatenated artist forms (e.g. "asliyankaya", "denizmergen", "melikenaz")
    const artistWords = foldSearch(artistName)
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
    const concatTargets = new Set();
    if (artistWords.length >= 2) {
        concatTargets.add(artistWords.join(""));
        concatTargets.add(`${artistWords[0]}${artistWords[artistWords.length - 1]}`);
        for (let i = 0; i < artistWords.length - 1; i++) {
            concatTargets.add(`${artistWords[i]}${artistWords[i + 1]}`);
        }
    }
    const wordTargets = new Set(artistWords.filter((w) => w.length >= 3));

    const tokens = working.split(" ").filter(Boolean);
    const filteredTokens = [];

    for (let i = 0; i < tokens.length; i++) {
        // Strip consecutive full artist word sequences (handles 2-letter name parts too)
        if (artistWords.length >= 2 && i + artistWords.length <= tokens.length) {
            let fullMatch = true;
            for (let k = 0; k < artistWords.length; k++) {
                if (foldSearch(tokens[i + k]) !== artistWords[k]) {
                    fullMatch = false;
                    break;
                }
            }
            if (fullMatch) {
                i += artistWords.length - 1;
                continue;
            }
        }

        const folded = foldSearch(tokens[i]);
        if (!folded) continue;
        if (concatTargets.has(folded) || wordTargets.has(folded)) {
            continue;
        }

        const pairMatch = COURSE_TOKEN_PAIR_REGEX.exec(tokens[i]);
        if (pairMatch) {
            filteredTokens.push(pairMatch[1].toUpperCase(), pairMatch[2]);
            continue;
        }

        filteredTokens.push(tokens[i]);
    }

    let formatted = filteredTokens.map(formatTitleToken).join(" ").replace(/\s+/g, " ").trim();

    if (!formatted || /^[\W\d_]+$/.test(formatted)) {
        const rootFallback = buildRootFallbackTitle(rootFolderTitle);
        formatted = rootFallback || rawBase.replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim() || "Untitled";
    }

    return formatted.slice(0, 120);
}

/**
 * Decode numeric and common named HTML entities.
 */
export function decodeHtmlEntities(str) {
    return String(str || "").replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, entity) => {
        if (entity.startsWith("#x") || entity.startsWith("#X")) {
            const cp = Number.parseInt(entity.slice(2), 16);
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
        }
        if (entity.startsWith("#")) {
            const cp = Number.parseInt(entity.slice(1), 10);
            return Number.isFinite(cp) ? String.fromCodePoint(cp) : full;
        }
        return NAMED_HTML_ENTITIES[entity] ?? full;
    });
}

/**
 * Parse Google Drive's public embeddedfolderview HTML page.
 */
export function parseEmbeddedFolderHtml(html) {
    const content = String(html || "");
    const titleMatch = /<title>([\s\S]*?)<\/title>/i.exec(content);
    const title = decodeHtmlEntities(titleMatch ? titleMatch[1] : "").trim();

    if (
        /Google Drive:\s*Sign-in/i.test(title) ||
        content.includes("accounts.google.com/ServiceLogin") ||
        content.includes("ServiceLogin?")
    ) {
        const err = new Error(
            "Google Drive folder is not publicly accessible. Share the folder as 'Anyone with the link (Viewer)' and try again.",
        );
        err.statusCode = 400;
        throw err;
    }

    const entries = [];
    const entryRegex =
        /id="entry-([^"]+)"[\s\S]*?href="([^"]+)"[\s\S]*?flip-entry-title">([^<]*)<\/div>[\s\S]*?flip-entry-last-modified"><div>([^<]*)<\/div>/g;

    let match;
    while ((match = entryRegex.exec(content)) !== null) {
        const id = decodeHtmlEntities(match[1]).trim();
        const href = decodeHtmlEntities(match[2]).trim();
        const name = decodeHtmlEntities(match[3]).normalize("NFC").trim();
        const lastModified = decodeHtmlEntities(match[4]).trim();
        const isFolder = href.includes("/folders/");
        entries.push({ id, href, name, lastModified, isFolder });
    }

    return { title, entries };
}

async function fetchEmbeddedFolder(folderId, fetchImpl) {
    const url = `https://drive.google.com/embeddedfolderview?id=${encodeURIComponent(folderId)}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
        const res = await fetchImpl(url, {
            method: "GET",
            redirect: "follow",
            signal: controller.signal,
            headers: {
                "Accept-Language": "en-US,en;q=0.9",
                "User-Agent":
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
            },
        });
        if (!res.ok) {
            const err = new Error(`Google Drive returned HTTP ${res.status} while reading folder ${folderId}.`);
            err.statusCode = 400;
            throw err;
        }
        const html = await res.text();
        return parseEmbeddedFolderHtml(html);
    } finally {
        clearTimeout(timeout);
    }
}

function mergeTags(defaultTags, courseCodes, autoCourseTags) {
    const out = [];
    const seen = new Set();
    const pushTag = (raw) => {
        const clean = String(raw || "").trim().slice(0, 32);
        if (!clean) return;
        const key = clean.toLowerCase();
        if (seen.has(key) || out.length >= 8) return;
        seen.add(key);
        out.push(clean);
    };

    for (const tag of defaultTags || []) pushTag(tag);
    if (autoCourseTags) {
        for (const code of courseCodes || []) pushTag(code);
    }
    return out;
}

/**
 * Recursively scan a public Google Drive folder for student submissions.
 */
export async function scanGDriveFolder(
    folderInput,
    { defaultTags = [], autoCourseTags = true, fetchImpl = fetch, maxDepth = 5 } = {},
) {
    const folderId = extractGDriveFolderId(folderInput);
    if (!folderId) {
        const err = new Error("Invalid Google Drive folder URL or ID.");
        err.statusCode = 400;
        throw err;
    }

    const rootPage = await fetchEmbeddedFolder(folderId, fetchImpl);
    const rootTitle = rootPage.title || folderId;
    const rootCourseCodes = extractCourseCodes(rootTitle);

    const items = [];
    const skipped = [];
    const warnings = [];
    const now = new Date();
    const visitedFolders = new Set([folderId]);

    if (rootPage.entries.length >= 50) {
        warnings.push(
            `Folder "${rootTitle}" returned ${rootPage.entries.length} items; Google Drive's public view may truncate folders with 50+ entries.`,
        );
    }

    async function walkEntries(entries, { depth, studentName, parentDateStr, pathParts }) {
        for (const entry of entries) {
            if (isHiddenOrSystemEntry(entry.name)) {
                skipped.push({
                    fileId: entry.id,
                    name: entry.name,
                    reason: "hidden",
                    folderPath: pathParts.join(" / "),
                });
                continue;
            }

            if (entry.isFolder) {
                if (depth >= maxDepth) {
                    warnings.push(`Max folder depth (${maxDepth}) reached at "${entry.name}".`);
                    continue;
                }
                if (visitedFolders.has(entry.id)) {
                    continue;
                }
                visitedFolders.add(entry.id);

                const nextStudentName = studentName || trimStudentFolderName(entry.name) || entry.name;
                const subPage = await fetchEmbeddedFolder(entry.id, fetchImpl);
                if (subPage.entries.length >= 50) {
                    warnings.push(
                        `Subfolder "${entry.name}" returned ${subPage.entries.length} items; Google Drive's public view may truncate folders with 50+ entries.`,
                    );
                }

                await walkEntries(subPage.entries, {
                    depth: depth + 1,
                    studentName: nextStudentName,
                    parentDateStr: entry.lastModified || parentDateStr,
                    pathParts: [...pathParts, entry.name],
                });
                continue;
            }

            const mediaType = getSupportedMediaType(entry.name);
            if (!mediaType) {
                skipped.push({
                    fileId: entry.id,
                    name: entry.name,
                    reason: "non_media",
                    folderPath: pathParts.join(" / "),
                });
                continue;
            }

            const parsedDate = parseDriveDate(entry.lastModified, now) || parseDriveDate(parentDateStr, now);
            const filename = entry.name.normalize("NFC");
            const artist = studentName || extractArtistFromFilename(filename, { rootFolderTitle: rootTitle }) || "Unknown Artist";
            const fileCourseCodes = extractCourseCodes(filename);
            const mergedCourseCodes = [...fileCourseCodes, ...rootCourseCodes];

            items.push({
                fileId: entry.id,
                gdriveUrl: `https://drive.google.com/file/d/${entry.id}/view`,
                filename,
                mediaType,
                artistName: artist,
                title: cleanTrackTitle(filename, { artistName: artist, rootFolderTitle: rootTitle }),
                year: parsedDate?.year ?? now.getUTCFullYear(),
                createdAt: parsedDate?.sqlDateTime ?? null,
                dateDisplay: parsedDate?.isoDate ?? "",
                tags: mergeTags(defaultTags, mergedCourseCodes, autoCourseTags),
                folderPath: pathParts.join(" / "),
            });
        }
    }

    await walkEntries(rootPage.entries, {
        depth: 0,
        studentName: "",
        parentDateStr: "",
        pathParts: [rootTitle],
    });

    return {
        folderId,
        folderTitle: rootTitle,
        items,
        skipped,
        warnings,
    };
}
