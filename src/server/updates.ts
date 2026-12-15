import express, { type Express, type Request, type Response } from "express";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { verifyAuthToken, extractBearerToken } from "./security.ts";

export const UPDATES_DIR = process.env.UPDATES_DIR || "/var/www/alkarrar-app/updates";

export interface AppUpdateManifest {
  hasUpdate: boolean;
  forceUpdate: boolean;
  buildSequence: number;
  version: string;
  downloadUrl: string;
  notes: string;
  fileSize?: number;
  checksum?: string;
  updatedAt?: string;
}

const SAFE_DEFAULT_MANIFEST: AppUpdateManifest = {
  hasUpdate: false,
  forceUpdate: false,
  buildSequence: 0,
  version: "1.0.0",
  downloadUrl: "",
  notes: "",
};

function ensureUpdatesDirExists(): string | null {
  try {
    const resolvedDir = path.resolve(UPDATES_DIR);
    if (!fs.existsSync(resolvedDir)) {
      fs.mkdirSync(resolvedDir, { recursive: true });
    }
    return resolvedDir;
  } catch {
    return null;
  }
}

function resolveConfinedPath(baseDir: string, fileName: string): string | null {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, fileName);
  if (!resolvedTarget.startsWith(resolvedBase + path.sep)) {
    return null;
  }
  return resolvedTarget;
}

function sanitizeVersion(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, "")
    .slice(0, 64);
}

function sanitizeApkFileName(raw: unknown, version: string): string {
  const fallback = `alkarrar-${version || Date.now()}.apk`;
  const base = path.basename(String(raw ?? "").trim() || fallback);
  const cleaned = base.replace(/[^a-zA-Z0-9._-]/g, "");
  if (!cleaned) return fallback;
  const lower = cleaned.toLowerCase();
  if (lower.endsWith(".apk") || lower.endsWith(".zip")) {
    return cleaned;
  }
  return `${cleaned}.apk`;
}

function parseBuildSequence(raw: unknown): number | null {
  if (typeof raw === "number") {
    return Number.isInteger(raw) && raw >= 0 ? raw : null;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseVersionAsSequence(rawVersion: unknown): number | null {
  if (typeof rawVersion !== "string" && typeof rawVersion !== "number") return null;
  const trimmed = String(rawVersion).trim();
  const match = trimmed.match(/^(\d+)(?:\.\d+)?/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseBooleanFlag(raw: unknown): boolean | null {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "yes") return true;
    if (lower === "false" || lower === "0" || lower === "no") return false;
  }
  if (typeof raw === "number") {
    if (raw === 1) return true;
    if (raw === 0) return false;
  }
  return null;
}

function readJsonManifestFile(filePath: string): AppUpdateManifest | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return null;

    const downloadUrl =
      typeof parsed.downloadUrl === "string" ? parsed.downloadUrl.trim() : "";
    const hasValidDownload = Boolean(downloadUrl);

    const parsedSeq =
      parseBuildSequence(parsed.buildSequence) ??
      parseBuildSequence(parsed.build_sequence) ??
      parseBuildSequence(parsed.sequence) ??
      parseVersionAsSequence(parsed.version);
    const buildSequence =
      parsedSeq !== null ? parsedSeq : hasValidDownload ? 1 : SAFE_DEFAULT_MANIFEST.buildSequence;

    const version =
      typeof parsed.version === "string" && parsed.version.trim()
        ? parsed.version.trim()
        : buildSequence > 0
          ? `1.0.${buildSequence}`
          : SAFE_DEFAULT_MANIFEST.version;
    const notes =
      typeof parsed.notes === "string"
        ? parsed.notes.trim()
        : typeof parsed.releaseNotes === "string"
          ? parsed.releaseNotes.trim()
          : "";
    const fileSize =
      typeof parsed.fileSize === "number" && Number.isFinite(parsed.fileSize) && parsed.fileSize > 0
        ? parsed.fileSize
        : undefined;
    const checksum =
      typeof parsed.checksum === "string" && parsed.checksum.trim()
        ? parsed.checksum.trim()
        : undefined;
    const updatedAt =
      typeof parsed.updatedAt === "string" && parsed.updatedAt.trim()
        ? parsed.updatedAt.trim()
        : undefined;

    const hasUpdate =
      typeof parsed.hasUpdate === "boolean"
        ? parsed.hasUpdate && hasValidDownload && buildSequence > 0
        : hasValidDownload && buildSequence > 0;
    const parsedForce = parseBooleanFlag(parsed.forceUpdate);
    const forceUpdate = parsedForce !== null ? parsedForce : hasUpdate;

    return {
      hasUpdate,
      forceUpdate,
      buildSequence,
      version,
      downloadUrl,
      notes,
      ...(fileSize ? { fileSize } : {}),
      ...(checksum ? { checksum } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };
  } catch {
    return null;
  }
}

export function readCurrentAppUpdateManifest(): AppUpdateManifest {
  const resolvedDir = path.resolve(UPDATES_DIR);
  const candidates = ["latest.json", "update.json"];

  for (const fileName of candidates) {
    const candidatePath = resolveConfinedPath(resolvedDir, fileName);
    if (!candidatePath) continue;
    const manifest = readJsonManifestFile(candidatePath);
    if (manifest) {
      return manifest;
    }
  }

  return { ...SAFE_DEFAULT_MANIFEST };
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function isAuthorizedToUploadUpdate(req: Request): Promise<boolean> {
  const configuredToken = (process.env.OTA_UPLOAD_TOKEN || "").trim();
  const headerToken =
    typeof req.headers["x-upload-token"] === "string"
      ? req.headers["x-upload-token"].trim()
      : "";
  const bearerToken = extractBearerToken(req) || "";

  if (configuredToken) {
    if (headerToken && constantTimeTokenMatch(headerToken, configuredToken)) {
      return true;
    }
    if (bearerToken && constantTimeTokenMatch(bearerToken, configuredToken)) {
      return true;
    }
  }

  if (bearerToken) {
    const user = await verifyAuthToken(bearerToken).catch(() => null);
    if (user && user.role === "admin") {
      return true;
    }
  }

  const remoteAddr = req.socket?.remoteAddress || "";
  const isDirectLoopback =
    (remoteAddr === "127.0.0.1" ||
      remoteAddr === "::1" ||
      remoteAddr === "::ffff:127.0.0.1") &&
    !req.headers["x-forwarded-for"] &&
    !req.headers["x-real-ip"];

  return isDirectLoopback;
}

interface ParsedMultipartUpload {
  fields: Record<string, string>;
  fileBuffer?: Buffer;
  fileName?: string;
}

function parseMultipartFormBuffer(body: Buffer, contentType: string): ParsedMultipartUpload | null {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) return null;

  const boundaryBuf = Buffer.from(`--${boundary}`, "utf8");
  const fields: Record<string, string> = {};
  let fileBuffer: Buffer | undefined;
  let fileName: string | undefined;

  let start = body.indexOf(boundaryBuf);
  while (start !== -1) {
    const partStart = start + boundaryBuf.length;
    if (body.slice(partStart, partStart + 2).equals(Buffer.from("--", "utf8"))) {
      break;
    }

    const headerOffset = body.slice(partStart, partStart + 2).equals(Buffer.from("\r\n", "utf8"))
      ? partStart + 2
      : partStart;
    const nextBoundary = body.indexOf(boundaryBuf, headerOffset);
    if (nextBoundary === -1) break;

    const headerEnd = body.indexOf(Buffer.from("\r\n\r\n", "utf8"), headerOffset);
    if (headerEnd === -1 || headerEnd >= nextBoundary) {
      start = nextBoundary;
      continue;
    }

    const rawHeaders = body.slice(headerOffset, headerEnd).toString("utf8");
    let contentEnd = nextBoundary;
    if (body.slice(contentEnd - 2, contentEnd).equals(Buffer.from("\r\n", "utf8"))) {
      contentEnd -= 2;
    }
    const partContent = body.slice(headerEnd + 4, contentEnd);

    const nameMatch = rawHeaders.match(/name="([^"]+)"/i);
    const filenameMatch = rawHeaders.match(/filename="([^"]*)"/i);
    const fieldName = nameMatch?.[1];

    if (filenameMatch && filenameMatch[1]) {
      fileName = filenameMatch[1];
      fileBuffer = partContent;
    } else if (fieldName) {
      fields[fieldName] = partContent.toString("utf8").trim();
    }

    start = nextBoundary;
  }

  return { fields, fileBuffer, fileName };
}

export function createUpdatesRouter() {
  const router = express.Router();

  // Public APK update check endpoint
  router.get("/api/app-update", (req: Request, res: Response) => {
    const manifest = readCurrentAppUpdateManifest();
    console.log(
      `[OTA] GET /api/app-update from=${req.ip || req.socket?.remoteAddress || "unknown"} version=${manifest.version} seq=${manifest.buildSequence} hasUpdate=${manifest.hasUpdate}`
    );
    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
    return res.json(manifest);
  });

  // Protected APK upload & manifest update endpoint
  router.post(
    "/api/app-update/upload",
    express.raw({
      type: [
        "multipart/form-data*",
        "application/vnd.android.package-archive",
        "application/zip",
        "application/octet-stream",
      ],
      limit: "250mb",
    }),
    async (req: Request, res: Response) => {
      try {
        const authorized = await isAuthorizedToUploadUpdate(req);
        if (!authorized) {
          return res.status(403).json({
            success: false,
            error: "Unauthorized app update upload request",
          });
        }

        const resolvedDir = ensureUpdatesDirExists();
        if (!resolvedDir) {
          return res.status(500).json({
            success: false,
            error: "Failed to access updates storage directory",
          });
        }

        const rawContentType = String(req.headers["content-type"] || "");
        const contentType = rawContentType.toLowerCase();
        let rawBuildSequence: unknown =
          req.query.buildSequence ?? req.headers["x-build-sequence"];
        let rawForceUpdate: unknown =
          req.query.forceUpdate ?? req.headers["x-force-update"];
        let rawVersion =
          typeof req.query.version === "string"
            ? req.query.version
            : typeof req.headers["x-app-version"] === "string"
              ? req.headers["x-app-version"]
              : "";
        let rawNotes =
          typeof req.query.notes === "string"
            ? req.query.notes
            : typeof req.headers["x-update-notes"] === "string"
              ? req.headers["x-update-notes"]
              : "";
        let rawChecksum =
          typeof req.query.checksum === "string"
            ? req.query.checksum
            : typeof req.headers["x-checksum"] === "string"
              ? req.headers["x-checksum"]
              : "";
        let rawFileName =
          typeof req.query.fileName === "string"
            ? req.query.fileName
            : typeof req.headers["x-file-name"] === "string"
              ? req.headers["x-file-name"]
              : "";
        let rawDownloadUrl = "";
        let packageBuffer: Buffer | null = null;

        if (Buffer.isBuffer(req.body)) {
          if (contentType.includes("multipart/form-data")) {
            const parsed = parseMultipartFormBuffer(req.body, rawContentType);
            if (!parsed) {
              return res.status(400).json({
                success: false,
                error: "Invalid multipart/form-data payload",
              });
            }
            rawBuildSequence =
              parsed.fields.buildSequence ??
              parsed.fields.build_sequence ??
              parsed.fields.sequence ??
              rawBuildSequence;
            rawForceUpdate = parsed.fields.forceUpdate ?? rawForceUpdate;
            rawVersion = parsed.fields.version || rawVersion;
            rawNotes = parsed.fields.notes || parsed.fields.releaseNotes || rawNotes;
            rawChecksum = parsed.fields.checksum || rawChecksum;
            rawFileName = parsed.fields.fileName || parsed.fileName || rawFileName;
            rawDownloadUrl = parsed.fields.downloadUrl || rawDownloadUrl;
            if (parsed.fileBuffer && parsed.fileBuffer.length > 0) {
              packageBuffer = parsed.fileBuffer;
            }
          } else {
            packageBuffer = req.body;
          }
        } else if (req.body && typeof req.body === "object") {
          rawBuildSequence =
            req.body.buildSequence ??
            req.body.build_sequence ??
            req.body.sequence ??
            rawBuildSequence;
          rawForceUpdate = req.body.forceUpdate ?? rawForceUpdate;
          rawVersion = req.body.version || rawVersion;
          rawNotes = req.body.notes || req.body.releaseNotes || rawNotes;
          rawChecksum = req.body.checksum || rawChecksum;
          rawFileName = req.body.fileName || rawFileName;
          rawDownloadUrl = req.body.downloadUrl || "";

          const b64 =
            req.body.apkBase64 ||
            req.body.fileBase64 ||
            req.body.zipBase64 ||
            req.body.bundleBase64 ||
            "";
          if (typeof b64 === "string" && b64.trim()) {
            const cleanedB64 = b64.replace(/^data:[^;]+;base64,/, "").trim();
            packageBuffer = Buffer.from(cleanedB64, "base64");
          }
        }

        const currentManifest = readCurrentAppUpdateManifest();
        const explicitSeq =
          parseBuildSequence(rawBuildSequence) ?? parseVersionAsSequence(rawVersion);
        const buildSequence =
          explicitSeq !== null && explicitSeq > 0
            ? explicitSeq
            : Math.max(0, currentManifest.buildSequence || 0) + 1;

        const forceUpdate = parseBooleanFlag(rawForceUpdate) ?? true;
        const version = sanitizeVersion(rawVersion) || `1.0.${buildSequence}`;

        let finalDownloadUrl = String(rawDownloadUrl || "").trim();
        let fileSize: number | undefined;
        let computedChecksum = String(rawChecksum || "").trim();

        if (packageBuffer && packageBuffer.length > 0) {
          const safeFileName = sanitizeApkFileName(rawFileName, `seq-${buildSequence}-${version}`);
          const packageTargetPath = resolveConfinedPath(resolvedDir, safeFileName);
          if (!packageTargetPath) {
            return res.status(400).json({
              success: false,
              error: "Invalid package filename",
            });
          }
          fs.writeFileSync(packageTargetPath, packageBuffer);
          fileSize = packageBuffer.length;
          if (!computedChecksum) {
            computedChecksum = crypto.createHash("sha256").update(packageBuffer).digest("hex");
          }
          finalDownloadUrl = `/updates/${safeFileName}`;
        }

        const isAllowedDownloadUrl =
          finalDownloadUrl.startsWith("/updates/") ||
          finalDownloadUrl.startsWith("https://") ||
          finalDownloadUrl.startsWith("http://");

        if (!finalDownloadUrl || !isAllowedDownloadUrl) {
          return res.status(400).json({
            success: false,
            error: "Either an .apk package file or a valid downloadUrl is required",
          });
        }

        const manifest: AppUpdateManifest = {
          hasUpdate: true,
          forceUpdate,
          buildSequence,
          version,
          downloadUrl: finalDownloadUrl,
          notes: String(rawNotes || "").trim(),
          ...(fileSize ? { fileSize } : {}),
          ...(computedChecksum ? { checksum: computedChecksum } : {}),
          updatedAt: new Date().toISOString(),
        };

        for (const manifestFile of ["latest.json", "update.json"]) {
          const manifestPath = resolveConfinedPath(resolvedDir, manifestFile);
          if (manifestPath) {
            fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
          }
        }

        return res.json({
          success: true,
          ...manifest,
        });
      } catch (err: any) {
        return res.status(500).json({
          success: false,
          error: err?.message || "Failed to process APK update upload",
        });
      }
    }
  );

  return router;
}

export function registerUpdatesRoutes(app: Express) {
  ensureUpdatesDirExists();

  // Serve uploaded .apk files directly BEFORE vite.middlewares and SPA fallback
  app.use(
    "/updates",
    express.static(UPDATES_DIR, {
      fallthrough: true,
      index: false,
      setHeaders: (res, filePath) => {
        const lower = filePath.toLowerCase();
        if (lower.endsWith(".apk")) {
          res.setHeader("Content-Type", "application/vnd.android.package-archive");
          res.setHeader(
            "Content-Disposition",
            `attachment; filename="${path.basename(filePath)}"`
          );
        } else if (lower.endsWith(".zip")) {
          res.setHeader("Content-Type", "application/zip");
        }
        res.setHeader("Cache-Control", "no-store");
      },
    })
  );

  app.use(createUpdatesRouter());
}
