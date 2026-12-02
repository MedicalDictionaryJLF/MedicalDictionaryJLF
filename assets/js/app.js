import {
  ATTACHMENT_PENDING_ACTION,
  ATTACHMENT_STATUS,
  attachmentHasPendingDelete,
  attachmentHasPendingOperation,
  attachmentHasPendingUpload,
  getDueRetryQueueItems,
  normalizeAttachmentStatus,
  normalizePendingAction,
  removeRetryQueueItem,
  summarizeAttachmentOperations,
  upsertRetryQueueItem
} from "./sync.js";
import { createDialogController, renderStatusMessage } from "./ui.js";
import { createMissingTranslationTracker, repairMojibake } from "./i18n.js";
import {
  buildAppPathForRoute,
  getRouteForScreen,
  getRouteFromLocation,
  getScreenForRoute,
  resolveBundledDataUrl
} from "./core/app-paths.js";
import { parseCSVLines, rowsToObjects, rowsToObjectsWithHeaders } from "./services/csv-utils.js";
import {
  ALLOWED_TAGS,
  ALL_SEARCH_DATASET_KEYS,
  LAB_DATASET_KEY,
  SEARCH_GROUP_DEFINITIONS,
  SEARCH_GROUP_LABEL_BY_KEY,
  createMedicalDataRepository
} from "./services/data-repository.js";
import { createSearchService } from "./services/search-service.js";
import { createQuizEngine } from "./services/quiz-service.js";
import {
  getMasteryState,
  isDifficultStudyRecord,
  isStudyDue,
  normalizeAnswer,
  recordStudyEvent,
  setManualDifficult
} from "./services/study-progress.js?v=75";
import { createStudyDeck } from "./services/study-deck.js?v=75";
import {
  PATIENT_TRAINER_SESSIONS_STORAGE_KEY,
  clearActivePatientTrainerAccountId,
  ensurePatientTrainerProfileShape,
  mergePatientTrainerProfiles,
  syncPatientTrainerHistoryWithProfile
} from "./services/patient-trainer-session-store.js?v=75";
import { createPharmacologyService } from "./pharmacology/pharmacology-service.js?v=2";
import { createPharmacologyUi } from "./pharmacology/pharmacology-ui.js?v=4";
import {
  buildClinicalCorrelationIndex,
  formatClinicalCorrelationAnswer,
  searchClinicalCorrelations
} from "./anatomy/clinical-correlation-search.js?v=1";
import { installSpecialtyParity, refreshSpecialtyParity } from "./anamnesis/specialty-parity.js?v=1";
import { buildObstetricAnamnesisForm, prepareObstetricFormForData, updateObstetricUi, applyObstetricLanguage, mergeObstetricData, revealRecordedObstetricDetails } from "./anamnesis/obstetric.js?v=4";
import {
  anatomyMuscleToLegacyRows,
  buildAnatomyStructureIndex,
  findRelatedClinicalCorrelations,
  getStructureAliases,
  getStructureRelations,
  getStructureTerm,
  normalizeAnatomyText,
  searchAnatomyStructures
} from "./anatomy/anatomy-structure-service.js?v=1";
import { createClinicalCorrelationService } from "./anatomy/clinical-correlation-service.js?v=1";
import {
  answerSearchQuestion,
  clearAiSessionToken,
  establishAiSession
} from "../../src/ai/client.js?v=2";
import {
  buildRelaxedPharmacologyQuery,
  looksLikeSmartQuestion,
  resolveAnatomyCollectionQuestion,
  resolveMuscleActionQuestion,
  resolvePharmacologyListQuestion
} from "./search/smart-search.js?v=1";

// ================================
// Google Drive Authentication
// ================================
// Replace with your OAuth Web Client ID from Google Cloud Console.
// Google Cloud OAuth setup:
// - Authorized JavaScript origins must include your app host (e.g. http://localhost:8000, https://<user>.github.io).
// - Required scope: https://www.googleapis.com/auth/drive.appdata
const GOOGLE_CLIENT_ID = "595058136144-2e6f4u64er110a38sdi6ludegbrkqbao.apps.googleusercontent.com";
const GOOGLE_SCOPES = "https://www.googleapis.com/auth/drive.appdata";
const APP_THEME_KEY = "app_theme";
const missingTranslationTracker = createMissingTranslationTracker();

// --- DOM helpers (prevents crashes if an element is missing) ---
const $ = (id)=>document.getElementById(id);
const on = (id, ev, fn)=>{ const el=$(id); if(!el){ console.warn('Missing element:', id); return; } el.addEventListener(ev, fn); };
const onOptional = (id, ev, fn)=>{ const el=$(id); if(!el) return; el.addEventListener(ev, fn); };

let gTokenClient = null;
let gAccessToken = "";
let gTokenExpiresAt = 0;
let gAuthInFlight = false;
let googleBtnWired = false;
let userProfile = null;
let profileFileId = "";
let profileFileEtag = "";
let profileDirty = false;
let profileAutosaveTimer = null;
let profileSaveInFlight = false;
let profileSaveQueued = false;
let anamnesisProfileSaveTimer = null;
let attachmentsCache = [];
let attachmentsSyncInFlight = false;
let driveManualSyncInFlight = false;
let storageSyncCooldownTimer = null;
let settingsDialogController = null;
let appReadyPromise = null;

window.addEventListener("storage", (event)=>{
  if(event.key !== PATIENT_TRAINER_SESSIONS_STORAGE_KEY || !isProfileSessionActive()) return;
  const result = syncPatientTrainerHistoryWithProfile(userProfile, { claimGuestSessions: false });
  if(result.changed){
    markProfileDirty();
    scheduleAnamnesisProfileSave(1200);
  }
});

// ===== Offline cache via IndexedDB (stores downloaded CSVs) =====
const IDB_NAME = "mdict_cache";
const IDB_STORE = "files";
const IDB_VERSION = 1;
const BUNDLED_DATA_CACHE_VERSION = "2026-10-12-anamnesis-v80";
const ATTACHMENTS_DB_NAME = "medical_dictionary_db";
const ATTACHMENTS_DB_VERSION = 1;
const ATTACHMENTS_STORE = "attachments";
const ATTACHMENT_SYNC_PREF_KEY = "attachment_sync_mode";
const ATTACHMENT_LAST_SYNC_KEY = "attachment_last_sync_at";
const ATTACHMENT_RETRY_QUEUE_KEY = "attachment_retry_queue_v1";
const DRIVE_MANUAL_SYNC_LAST_KEY = "drive_manual_sync_last_at";
const DRIVE_MANUAL_SYNC_COOLDOWN_MS = 10 * 60 * 1000;
const STORAGE_MODE_LOCAL = "local";
const STORAGE_MODE_DRIVE = "drive";

function idbOpen(dbName = IDB_NAME, version = IDB_VERSION, onUpgrade = null){
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, version);
    req.onupgradeneeded = () => {
      if(typeof onUpgrade === "function"){
        onUpgrade(req.result, req.transaction, req.oldVersion, req.newVersion);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key){
  const db = await idbOpen(IDB_NAME, IDB_VERSION, (upgradeDb)=>{
    if(!upgradeDb.objectStoreNames.contains(IDB_STORE)){
      upgradeDb.createObjectStore(IDB_STORE);
    }
  });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readonly");
    const store = tx.objectStore(IDB_STORE);
    const req = store.get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value){
  const db = await idbOpen(IDB_NAME, IDB_VERSION, (upgradeDb)=>{
    if(!upgradeDb.objectStoreNames.contains(IDB_STORE)){
      upgradeDb.createObjectStore(IDB_STORE);
    }
  });
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, "readwrite");
    const store = tx.objectStore(IDB_STORE);
    const req = store.put(value, key);
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

function openAttachmentsDb(){
  return idbOpen(ATTACHMENTS_DB_NAME, ATTACHMENTS_DB_VERSION, (upgradeDb)=>{
    if(!upgradeDb.objectStoreNames.contains(ATTACHMENTS_STORE)){
      upgradeDb.createObjectStore(ATTACHMENTS_STORE, { keyPath: "id" });
    }
  });
}

function normalizeAttachmentStorageMode(raw){
  const value = String(raw || "").toLowerCase();
  return value === STORAGE_MODE_DRIVE ? STORAGE_MODE_DRIVE : STORAGE_MODE_LOCAL;
}

function normalizeAttachmentRecord(record){
  const input = record && typeof record === "object" ? record : {};
  const now = nowIso();
  const storageMode = normalizeAttachmentStorageMode(input.storageMode || STORAGE_MODE_LOCAL);
  const pendingAction = normalizePendingAction(input.pendingAction);
  const driveFileId = input.driveFileId ? String(input.driveFileId) : null;
  const normalizedStatus = normalizeAttachmentStatus(input.status || ATTACHMENT_STATUS.LOCAL_ONLY);
  const legacyUploadPending = storageMode === STORAGE_MODE_DRIVE && !driveFileId;
  return {
    id: String(input.id || ""),
    filename: String(input.filename || "attachment.txt"),
    mimeType: String(input.mimeType || "text/plain"),
    size: Math.max(0, Number(input.size) || 0),
    createdAt: String(input.createdAt || now),
    status: normalizedStatus,
    storageMode,
    driveFileId,
    pendingAction:
      pendingAction !== ATTACHMENT_PENDING_ACTION.NONE
        ? pendingAction
        : normalizedStatus === ATTACHMENT_STATUS.DELETE_PENDING
          ? ATTACHMENT_PENDING_ACTION.DELETE
          : legacyUploadPending
            ? ATTACHMENT_PENDING_ACTION.UPLOAD
            : ATTACHMENT_PENDING_ACTION.NONE,
    lastError: input.lastError ? String(input.lastError) : "",
    retryCount: Math.max(0, Number(input.retryCount) || 0),
    blob: input.blob instanceof Blob ? input.blob : new Blob([""], { type: "text/plain" })
  };
}

async function idbPutAttachment(record){
  const db = await openAttachmentsDb();
  const normalized = normalizeAttachmentRecord(record);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACHMENTS_STORE, "readwrite");
    const store = tx.objectStore(ATTACHMENTS_STORE);
    const req = store.put(normalized);
    req.onsuccess = () => resolve(normalized);
    req.onerror = () => reject(req.error);
  });
}

async function idbGetAttachment(id){
  const db = await openAttachmentsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACHMENTS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENTS_STORE);
    const req = store.get(String(id || ""));
    req.onsuccess = () => resolve(req.result ? normalizeAttachmentRecord(req.result) : null);
    req.onerror = () => reject(req.error);
  });
}

async function idbListAttachments(){
  const db = await openAttachmentsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACHMENTS_STORE, "readonly");
    const store = tx.objectStore(ATTACHMENTS_STORE);
    const req = store.getAll();
    req.onsuccess = () => {
      const rows = Array.isArray(req.result) ? req.result.map(normalizeAttachmentRecord) : [];
      rows.sort((a, b)=> String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
      resolve(rows);
    };
    req.onerror = () => reject(req.error);
  });
}

async function idbDeleteAttachment(id){
  const db = await openAttachmentsDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(ATTACHMENTS_STORE, "readwrite");
    const store = tx.objectStore(ATTACHMENTS_STORE);
    const req = store.delete(String(id || ""));
    req.onsuccess = () => resolve(true);
    req.onerror = () => reject(req.error);
  });
}

async function refreshBaseFilesCache(){
  // Static datasets are bundled and loaded locally from /data.
}

function withBundledDataCacheVersion(url){
  try{
    const parsed = new URL(String(url || ""), window.location.href);
    parsed.searchParams.set("v", BUNDLED_DATA_CACHE_VERSION);
    return parsed.href;
  }catch(error){
    const separator = String(url || "").includes("?") ? "&" : "?";
    return `${url}${separator}v=${encodeURIComponent(BUNDLED_DATA_CACHE_VERSION)}`;
  }
}

/**
 * Load base data file:
 * 1) IndexedDB cache (if present)
 * 2) local file in /data (fallback)
 */
async function loadBaseFile(filenameOrPath){
  const raw = String(filenameOrPath || "");
  const normalized = raw.replace(/^\/+/, "");
  const cacheKey = "file:base/" + normalized.replace(/^data\//, "");

  const cached = await idbGet(cacheKey);
  if(cached?.text && cached.bundle_version === BUNDLED_DATA_CACHE_VERSION) return cached.text;

  // Local fallback from /data/
  const localPath = normalized.startsWith("data/") ? normalized.slice(5) : normalized;
  let text = "";
  try{
    text = await loadFile(withBundledDataCacheVersion(resolveBundledDataUrl(localPath)));
  }catch(error){
    if(cached?.text) return cached.text;
    throw error;
  }
  try{
    await idbSet(cacheKey, {
      text,
      bundle_version: BUNDLED_DATA_CACHE_VERSION,
      updated_at: null,
      filename: localPath,
      saved_at: new Date().toISOString()
    });
  }catch(e){}
  return text;
}

function setLoginStatus(text, type = "info") {
  const targets = [
    document.getElementById("google-auth-status")
  ].filter(Boolean);
  for(const el of targets){
    el.textContent = String(text || "");
    el.style.display = "block";
    el.style.background =
      type === "ok" ? "#eafaf0" :
      type === "error" ? "#fde8e8" :
      "#ecfdf5";
  }
}

function clearLoginStatus(){
  const targets = [
    document.getElementById("google-auth-status")
  ].filter(Boolean);
  for(const el of targets){
    el.style.display = "none";
    el.textContent = "";
    el.style.background = "";
  }
}

function getAttachmentSyncMode(){
  const saved = String(localStorage.getItem(ATTACHMENT_SYNC_PREF_KEY) || STORAGE_MODE_LOCAL).toLowerCase();
  return saved === STORAGE_MODE_DRIVE ? STORAGE_MODE_DRIVE : STORAGE_MODE_LOCAL;
}

function setAttachmentSyncMode(mode){
  const normalized = normalizeAttachmentStorageMode(mode);
  localStorage.setItem(ATTACHMENT_SYNC_PREF_KEY, normalized);
  return normalized;
}

function isDriveSyncEnabled(){
  return getAttachmentSyncMode() === STORAGE_MODE_DRIVE;
}

function setAttachmentMessage(text, tone = "info"){
  const el = document.getElementById("attachments-msg");
  if(!el) return;
  renderStatusMessage(el, { text: String(text || ""), tone });
}

function readAttachmentRetryQueue(){
  try{
    const raw = localStorage.getItem(ATTACHMENT_RETRY_QUEUE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  }catch(e){
    return [];
  }
}

function writeAttachmentRetryQueue(queue){
  localStorage.setItem(ATTACHMENT_RETRY_QUEUE_KEY, JSON.stringify(Array.isArray(queue) ? queue : []));
}

function enqueueAttachmentRetry(id, action, attempts = 1){
  const normalizedAction = normalizePendingAction(action);
  if(!id || normalizedAction === ATTACHMENT_PENDING_ACTION.NONE) return;
  const nextAttempts = Math.max(1, Number(attempts) || 1);
  const delayMs = Math.min(30000, 1500 * (2 ** Math.max(0, nextAttempts - 1)));
  const queue = upsertRetryQueueItem(readAttachmentRetryQueue(), {
    id: String(id),
    action: normalizedAction,
    attempts: nextAttempts,
    dueAt: Date.now() + delayMs
  });
  writeAttachmentRetryQueue(queue);
}

function clearAttachmentRetry(id, action){
  writeAttachmentRetryQueue(removeRetryQueueItem(readAttachmentRetryQueue(), { id, action }));
}

function formatAttachmentSize(bytes){
  const b = Math.max(0, Number(bytes) || 0);
  if(b < 1024) return `${b} B`;
  if(b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if(b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function getAttachmentStatusLabel(status){
  const s = normalizeAttachmentStatus(status);
  if(s === ATTACHMENT_STATUS.SYNCING) return tOr("attachment_status_syncing", "Syncing");
  if(s === ATTACHMENT_STATUS.SYNCED) return tOr("attachment_status_synced", "Synced");
  if(s === ATTACHMENT_STATUS.DELETE_PENDING) return tOr("attachment_status_delete_pending", "Delete pending");
  if(s === ATTACHMENT_STATUS.ERROR) return tOr("attachment_status_error", "Error");
  return tOr("attachment_status_local_only", "Local only");
}

function attachmentNeedsSync(record){
  return attachmentHasPendingOperation(record);
}

function listSyncCandidates(){
  return attachmentsCache.filter(row => attachmentHasPendingUpload(row));
}

function listDeleteCandidates(){
  return attachmentsCache.filter(row => attachmentHasPendingDelete(row));
}

function formatSyncTimestamp(value){
  const text = String(value || "").trim();
  if(!text) return tOr("never", "never");
  const dt = new Date(text);
  if(Number.isNaN(dt.getTime())) return tOr("never", "never");
  try{
    return dt.toLocaleString();
  }catch(e){
    return dt.toISOString();
  }
}

function getDriveManualSyncLastAt(){
  return localStorage.getItem(DRIVE_MANUAL_SYNC_LAST_KEY) || localStorage.getItem(ATTACHMENT_LAST_SYNC_KEY) || "";
}

function getDriveManualSyncCooldownRemaining(){
  const last = getDriveManualSyncLastAt();
  if(!last) return 0;
  const lastMs = new Date(last).getTime();
  if(!Number.isFinite(lastMs)) return 0;
  return Math.max(0, DRIVE_MANUAL_SYNC_COOLDOWN_MS - (Date.now() - lastMs));
}

function formatSyncCooldown(ms){
  const totalSeconds = Math.max(0, Math.ceil((Number(ms) || 0) / 1000));
  if(totalSeconds <= 0) return tOr("available_now", "available now");
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if(minutes <= 0) return `${seconds}s`;
  return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
}

function scheduleStorageSyncCooldownRefresh(remainingMs){
  if(storageSyncCooldownTimer){
    clearTimeout(storageSyncCooldownTimer);
    storageSyncCooldownTimer = null;
  }
  const delay = Math.max(0, Number(remainingMs) || 0);
  if(delay > 0){
    storageSyncCooldownTimer = setTimeout(()=>{
      storageSyncCooldownTimer = null;
      refreshStorageSyncUI();
    }, Math.min(delay + 500, DRIVE_MANUAL_SYNC_COOLDOWN_MS + 1000));
  }
}

function setFeatureStatus(containerId, text, tone = "loading"){
  const el = document.getElementById(containerId);
  if(!el) return;
  if(!text){
    el.innerHTML = "";
    return;
  }
  el.innerHTML = `<p class="feature-status" data-status-tone="${escapeHTML(tone)}">${escapeHTML(text)}</p>`;
}

function openSyncAccountRequiredModal(){
  const overlay = document.getElementById("sync-account-required-overlay");
  if(!overlay) return;
  overlay.classList.remove("hidden");
  overlay.setAttribute("aria-hidden", "false");
  const primary = document.getElementById("sync-account-connect");
  window.setTimeout(()=> primary?.focus(), 0);
}

function closeSyncAccountRequiredModal(){
  const overlay = document.getElementById("sync-account-required-overlay");
  if(!overlay) return;
  overlay.classList.add("hidden");
  overlay.setAttribute("aria-hidden", "true");
}

function refreshStorageSyncUI(){
  const mode = getAttachmentSyncMode();
  const localRadio = document.getElementById("storage-mode-local");
  const driveRadio = document.getElementById("storage-mode-drive");
  const driveControls = document.getElementById("drive-sync-controls");
  const connectBtn = document.getElementById("drive-connect-btn");
  const connectStatus = document.getElementById("drive-connection-status");
  const syncStatus = document.getElementById("drive-sync-status");
  const entrySyncBtn = document.getElementById("entry-sync-now-btn");
  const settingsSyncBtn = document.getElementById("drive-sync-now-btn");
  const syncSummary = summarizeAttachmentOperations(attachmentsCache);
  const lastSyncAt = getDriveManualSyncLastAt();
  const cooldownRemaining = getDriveManualSyncCooldownRemaining();
  const loggedIn = !!state.currentUser || isProfileSessionActive();
  if(localRadio) localRadio.checked = mode === STORAGE_MODE_LOCAL;
  if(driveRadio) driveRadio.checked = mode === STORAGE_MODE_DRIVE;
  if(driveControls) driveControls.classList.toggle("hidden", mode !== STORAGE_MODE_DRIVE);
  if(connectBtn){
    connectBtn.classList.toggle("hidden", loggedIn);
    connectBtn.disabled = gAuthInFlight || driveManualSyncInFlight;
  }
  if(connectStatus){
    connectStatus.textContent = loggedIn
      ? `${tOr("connected_as", "Connected as")} ${state.currentUserEmail || state.currentUser}`
      : gAuthInFlight
        ? tOr("auth_connecting", "Connecting...")
      : tOr("storage_not_connected", "Not connected");
  }
  if(syncStatus){
    const nextSync = cooldownRemaining > 0
      ? `${tOr("available_in", "available in")} ${formatSyncCooldown(cooldownRemaining)}`
      : tOr("available_now", "available now");
    syncStatus.textContent = `${tOr("last_sync", "Last sync")}: ${formatSyncTimestamp(lastSyncAt)} | ${tOr("next_sync", "Next sync")}: ${nextSync} | ${tOr("pending_operations", "Pending")}: ${syncSummary.pendingCount}`;
  }
  if(entrySyncBtn){
    entrySyncBtn.classList.toggle("hidden", mode !== STORAGE_MODE_DRIVE);
    entrySyncBtn.disabled = attachmentsSyncInFlight || syncSummary.pendingCount <= 0;
  }
  if(settingsSyncBtn){
    settingsSyncBtn.disabled = driveManualSyncInFlight || attachmentsSyncInFlight || mode !== STORAGE_MODE_DRIVE || cooldownRemaining > 0;
    settingsSyncBtn.title = !loggedIn
      ? tOr("sync_sign_in_required_title", "Google account required")
      : cooldownRemaining > 0
        ? `${tOr("next_sync", "Next sync")}: ${formatSyncCooldown(cooldownRemaining)}`
        : "";
  }
  scheduleStorageSyncCooldownRefresh(cooldownRemaining);
}

async function loadAttachmentsFromDb(){
  try{
    attachmentsCache = await idbListAttachments();
  }catch(e){
    attachmentsCache = [];
    console.warn("Failed to load attachments from IndexedDB:", e);
    setAttachmentMessage(tOr("attachments_load_failed", "Failed to load attachments."), "error");
  }
}

function renderAttachmentsList(){
  const container = document.getElementById("attachments-list");
  if(!container) return;
  const driveMode = isDriveSyncEnabled();
  if(!attachmentsCache.length){
    container.innerHTML = `<p class="muted" style="margin:8px 0 0 0">${escapeHTML(tOr("attachments_none_yet", "No attachments yet."))}</p>`;
    refreshStorageSyncUI();
    return;
  }
  container.innerHTML = attachmentsCache.map((item)=>{
    const status = normalizeAttachmentStatus(item.status);
    const statusLabel = getAttachmentStatusLabel(status);
    const syncBtn = driveMode
      ? `<button type="button" data-action="sync" data-id="${escapeHTML(item.id)}" ${attachmentNeedsSync(item) ? "" : "disabled"}>${escapeHTML(attachmentHasPendingDelete(item) ? tOr("attachment_retry_delete", "Retry delete") : tOr("sync_now", "Sync now"))}</button>`
      : "";
    const removeDisabled = status === ATTACHMENT_STATUS.DELETE_PENDING ? "disabled" : "";
    return `
      <div class="attachment-item">
        <div class="attachment-meta">
          <strong>${escapeHTML(item.filename)}</strong>
          <div class="small">${escapeHTML(formatAttachmentSize(item.size))} | ${escapeHTML(item.mimeType || "text/plain")}</div>
        </div>
        <span class="badge attachment-status-${status}">${escapeHTML(statusLabel)}</span>
        <div class="attachment-actions">
          <button type="button" data-action="preview" data-id="${escapeHTML(item.id)}">${escapeHTML(tOr("preview", "Preview"))}</button>
          ${syncBtn}
          <button type="button" data-action="remove" data-id="${escapeHTML(item.id)}" ${removeDisabled}>${escapeHTML(tOr("remove", "Remove"))}</button>
        </div>
      </div>
    `;
  }).join("");
  refreshStorageSyncUI();
}

async function upsertAttachmentRecord(record){
  const saved = await idbPutAttachment(record);
  const idx = attachmentsCache.findIndex(row => row.id === saved.id);
  if(idx >= 0) attachmentsCache[idx] = saved;
  else attachmentsCache.unshift(saved);
  attachmentsCache.sort((a, b)=> String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
  return saved;
}

async function removeAttachmentRecord(id){
  const targetId = String(id || "");
  if(!targetId) return;
  await idbDeleteAttachment(targetId);
  attachmentsCache = attachmentsCache.filter(row => row.id !== targetId);
  clearAttachmentRetry(targetId, ATTACHMENT_PENDING_ACTION.UPLOAD);
  clearAttachmentRetry(targetId, ATTACHMENT_PENDING_ACTION.DELETE);
}

function createAttachmentId(){
  if(typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function"){
    return `att:${crypto.randomUUID()}`;
  }
  return `att:${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function isTxtFile(file){
  if(!(file instanceof File)) return false;
  const name = String(file.name || "").toLowerCase();
  const type = String(file.type || "").toLowerCase();
  return name.endsWith(".txt") || type === "text/plain";
}

function normalizeAttachmentFilename(name){
  const raw = String(name || "").trim();
  const safe = raw.replace(/[\\/:*?"<>|]+/g, "_");
  if(!safe) return `attachment_${Date.now()}.txt`;
  if(/\.txt$/i.test(safe)) return safe;
  return `${safe}.txt`;
}

function buildAttachmentRecordFromBlob(filename, blob){
  const mode = getAttachmentSyncMode();
  const b = blob instanceof Blob ? blob : new Blob([""], { type: "text/plain" });
  return {
    id: createAttachmentId(),
    filename: normalizeAttachmentFilename(filename),
    mimeType: "text/plain",
    size: Number(b.size) || 0,
    createdAt: nowIso(),
    status: ATTACHMENT_STATUS.LOCAL_ONLY,
    storageMode: mode === STORAGE_MODE_DRIVE ? STORAGE_MODE_DRIVE : STORAGE_MODE_LOCAL,
    driveFileId: null,
    pendingAction: mode === STORAGE_MODE_DRIVE ? ATTACHMENT_PENDING_ACTION.UPLOAD : ATTACHMENT_PENDING_ACTION.NONE,
    lastError: "",
    retryCount: 0,
    blob: b
  };
}

async function handleAttachmentFiles(fileList){
  const files = Array.from(fileList || []);
  if(!files.length) return;
  for(const file of files){
    if(!isTxtFile(file)){
      setAttachmentMessage(tOr("attachment_only_txt_supported", "Only .txt attachments are supported."), "error");
      continue;
    }
    const record = buildAttachmentRecordFromBlob(String(file.name || "attachment.txt"), file);
    await upsertAttachmentRecord(record);
  }
  renderAttachmentsList();
  setAttachmentMessage(tOr("attachment_saved_local", "Attachment saved locally."));
}

async function handleManualAttachmentCreate(){
  const filenameEl = document.getElementById("attachment-manual-filename");
  const contentEl = document.getElementById("attachment-manual-content");
  if(!filenameEl || !contentEl) return;
  const filename = normalizeAttachmentFilename(filenameEl.value || "");
  const content = String(contentEl.value || "");
  if(!content.trim()){
    setAttachmentMessage(tOr("attachment_manual_empty", "Attachment text is empty."), "error");
    return;
  }
  const blob = new Blob([content], { type: "text/plain" });
  const record = buildAttachmentRecordFromBlob(filename, blob);
  await upsertAttachmentRecord(record);
  contentEl.value = "";
  filenameEl.value = "";
  renderAttachmentsList();
  setAttachmentMessage(tOr("attachment_text_added", "Text added as attachment."));
}

function refreshAttachmentInputModeUI(){
  const modeSel = document.getElementById("attachment-input-mode");
  const manualWrap = document.getElementById("attachment-manual-wrap");
  const uploadBtn = document.getElementById("attachment-upload-btn");
  if(!modeSel || !manualWrap || !uploadBtn) return;
  const mode = String(modeSel.value || "upload");
  const manual = mode === "manual";
  manualWrap.classList.toggle("hidden", !manual);
  uploadBtn.classList.toggle("hidden", manual);
}

async function openAttachmentPreview(id){
  const overlay = document.getElementById("attachment-preview-overlay");
  const content = document.getElementById("attachment-preview-content");
  if(!overlay || !content) return;
  const record = attachmentsCache.find(row => row.id === String(id || ""));
  if(!record || !(record.blob instanceof Blob)){
    setAttachmentMessage(tOr("attachment_preview_unavailable", "Attachment preview is unavailable."), "error");
    return;
  }
  const text = await record.blob.text();
  content.textContent = String(text || "").slice(0, 2000);
  overlay.classList.remove("hidden");
}

function closeAttachmentPreview(){
  const overlay = document.getElementById("attachment-preview-overlay");
  if(overlay) overlay.classList.add("hidden");
}

function ensureGisScriptLoaded(){
  if(window.google && google.accounts && google.accounts.oauth2){
    return Promise.resolve(true);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    let script = document.querySelector('script[src*="accounts.google.com/gsi/client"]');
    const cleanupFns = [];
    const finish = (ok, err = null) => {
      if(settled) return;
      settled = true;
      cleanupFns.forEach(fn => {
        try{ fn(); }catch(e){}
      });
      if(ok) resolve(true);
      else reject(err || new Error("Google Identity Services script not loaded."));
    };
    const hasGis = () => !!(window.google && google.accounts && google.accounts.oauth2);
    const check = () => {
      if(hasGis()) finish(true);
    };
    const loadHandler = () => setTimeout(check, 0);
    const errorHandler = () => finish(false, new Error("Failed to load Google Identity Services."));
    const interval = setInterval(check, 100);
    const timeout = setTimeout(() => {
      finish(false, new Error("Google Identity Services script not loaded. Check your internet connection or script blockers."));
    }, 12000);
    cleanupFns.push(()=> clearInterval(interval), ()=> clearTimeout(timeout));
    if(!script){
      script = document.createElement("script");
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.defer = true;
      document.head.appendChild(script);
    }
    script.addEventListener("load", loadHandler);
    script.addEventListener("error", errorHandler);
    cleanupFns.push(
      ()=> script.removeEventListener("load", loadHandler),
      ()=> script.removeEventListener("error", errorHandler)
    );
    check();
  });
}

function hasGoogleDriveAccess(){
  if(!gAccessToken) return false;
  if(gTokenExpiresAt <= 0) return true;
  return Date.now() < (gTokenExpiresAt - 10000);
}

async function ensureDriveConnection(){
  if(hasGoogleDriveAccess()) return true;
  await ensureGisScriptLoaded();
  requestGoogleAccessTokenFromClick();
  return false;
}

async function uploadAttachmentToDrive(record){
  const metadata = {
    name: record.filename,
    parents: ["appDataFolder"]
  };
  const boundary = `mdict_upload_${Math.random().toString(36).slice(2)}`;
  const body = new Blob([
    `--${boundary}\r\n`,
    "Content-Type: application/json; charset=UTF-8\r\n\r\n",
    JSON.stringify(metadata),
    `\r\n--${boundary}\r\n`,
    `Content-Type: ${record.mimeType || "text/plain"}\r\n\r\n`,
    record.blob,
    `\r\n--${boundary}--`
  ]);
  const res = await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: {
      "Content-Type": `multipart/related; boundary=${boundary}`
    },
    body
  });
  const data = await res.json();
  return String(data && data.id || "");
}

async function deleteAttachmentFromDrive(driveFileId){
  const id = String(driveFileId || "").trim();
  if(!id) return true;
  await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}`, {
    method: "DELETE"
  });
  return true;
}

async function markAttachmentDeletePending(id){
  const record = attachmentsCache.find(row => row.id === String(id || ""));
  if(!record) return null;
  return upsertAttachmentRecord({
    ...record,
    status: ATTACHMENT_STATUS.DELETE_PENDING,
    pendingAction: ATTACHMENT_PENDING_ACTION.DELETE,
    lastError: "",
    retryCount: Math.max(0, Number(record.retryCount) || 0)
  });
}

async function requestAttachmentRemoval(id){
  const record = attachmentsCache.find(row => row.id === String(id || ""));
  if(!record) return false;
  if(!record.driveFileId){
    await removeAttachmentRecord(record.id);
    return true;
  }
  await markAttachmentDeletePending(record.id);
  renderAttachmentsList();
  const connected = await ensureDriveConnection();
  if(!connected){
    enqueueAttachmentRetry(record.id, ATTACHMENT_PENDING_ACTION.DELETE, Number(record.retryCount || 0) + 1);
    setAttachmentMessage(tOr("attachment_delete_pending", "Attachment marked for deletion. Retry after Google Drive connects."));
    return false;
  }
  return syncAttachmentRecord(record.id);
}

async function syncAttachmentUpload(record){
  await upsertAttachmentRecord({
    ...record,
    status: ATTACHMENT_STATUS.SYNCING,
    storageMode: STORAGE_MODE_DRIVE,
    pendingAction: ATTACHMENT_PENDING_ACTION.UPLOAD,
    lastError: ""
  });
  renderAttachmentsList();
  try{
    const driveFileId = await uploadAttachmentToDrive(record);
    await upsertAttachmentRecord({
      ...record,
      status: ATTACHMENT_STATUS.SYNCED,
      storageMode: STORAGE_MODE_DRIVE,
      driveFileId: driveFileId || record.driveFileId || null,
      pendingAction: ATTACHMENT_PENDING_ACTION.NONE,
      lastError: "",
      retryCount: 0
    });
    clearAttachmentRetry(record.id, ATTACHMENT_PENDING_ACTION.UPLOAD);
    return true;
  }catch(e){
    console.warn("Attachment sync failed:", e);
    const retryCount = Math.max(1, Number(record.retryCount) || 0) + 1;
    await upsertAttachmentRecord({
      ...record,
      status: ATTACHMENT_STATUS.ERROR,
      storageMode: STORAGE_MODE_DRIVE,
      pendingAction: ATTACHMENT_PENDING_ACTION.UPLOAD,
      lastError: String(e && e.message || e || ""),
      retryCount
    });
    enqueueAttachmentRetry(record.id, ATTACHMENT_PENDING_ACTION.UPLOAD, retryCount);
    return false;
  }
}

async function syncAttachmentDelete(record){
  await upsertAttachmentRecord({
    ...record,
    status: ATTACHMENT_STATUS.DELETE_PENDING,
    pendingAction: ATTACHMENT_PENDING_ACTION.DELETE,
    lastError: ""
  });
  renderAttachmentsList();
  try{
    await deleteAttachmentFromDrive(record.driveFileId);
    clearAttachmentRetry(record.id, ATTACHMENT_PENDING_ACTION.DELETE);
    await removeAttachmentRecord(record.id);
    return true;
  }catch(e){
    console.warn("Attachment delete failed:", e);
    const retryCount = Math.max(1, Number(record.retryCount) || 0) + 1;
    await upsertAttachmentRecord({
      ...record,
      status: ATTACHMENT_STATUS.ERROR,
      pendingAction: ATTACHMENT_PENDING_ACTION.DELETE,
      lastError: String(e && e.message || e || ""),
      retryCount
    });
    enqueueAttachmentRetry(record.id, ATTACHMENT_PENDING_ACTION.DELETE, retryCount);
    return false;
  }
}

async function syncAttachmentRecord(id){
  const record = attachmentsCache.find(row => row.id === String(id || ""));
  if(!record) return false;
  if(!isDriveSyncEnabled()) return false;
  if(attachmentHasPendingDelete(record)) return syncAttachmentDelete(record);
  if(!(record.blob instanceof Blob)) return false;
  return syncAttachmentUpload(record);
}

async function processDueAttachmentRetries(){
  const dueItems = getDueRetryQueueItems(readAttachmentRetryQueue(), Date.now());
  if(!dueItems.length) return;
  for(const item of dueItems){
    const record = attachmentsCache.find(row => row.id === String(item && item.id || ""));
    if(!record){
      clearAttachmentRetry(item.id, item.action);
      continue;
    }
    if(normalizePendingAction(item.action) === ATTACHMENT_PENDING_ACTION.DELETE){
      await syncAttachmentDelete(record);
      continue;
    }
    if(normalizePendingAction(item.action) === ATTACHMENT_PENDING_ACTION.UPLOAD){
      await syncAttachmentUpload(record);
    }
  }
}

async function syncAllAttachments(){
  if(attachmentsSyncInFlight) return;
  if(!isDriveSyncEnabled()){
    setAttachmentMessage(tOr("attachment_drive_sync_disabled", "Drive sync is disabled. Select Google Drive sync in Settings."), "error");
    return;
  }
  const connected = await ensureDriveConnection();
  if(!connected){
    setAttachmentMessage(tOr("attachment_connect_drive_first", "Connect Google Drive first, then run sync again."), "error");
    refreshStorageSyncUI();
    return;
  }

  const syncSummary = summarizeAttachmentOperations(attachmentsCache);
  if(syncSummary.pendingCount === 0){
    setAttachmentMessage(tOr("attachment_nothing_pending", "No pending attachment operations."));
    refreshStorageSyncUI();
    return;
  }

  attachmentsSyncInFlight = true;
  refreshStorageSyncUI();
  let success = 0;
  let failed = 0;
  await processDueAttachmentRetries();
  const deleteCandidates = listDeleteCandidates();
  for(const row of deleteCandidates){
    // eslint-disable-next-line no-await-in-loop
    const ok = await syncAttachmentDelete(row);
    if(ok) success += 1;
    else failed += 1;
    renderAttachmentsList();
  }
  const uploadCandidates = listSyncCandidates();
  for(const row of uploadCandidates){
    // eslint-disable-next-line no-await-in-loop
    const ok = await syncAttachmentUpload(row);
    if(ok) success += 1;
    else failed += 1;
    renderAttachmentsList();
  }
  attachmentsSyncInFlight = false;
  if(failed === 0) localStorage.setItem(ATTACHMENT_LAST_SYNC_KEY, nowIso());
  refreshStorageSyncUI();
  if(failed > 0){
    setAttachmentMessage(
      tOr("attachment_sync_finished_with_errors", "Sync finished: {success} completed, {failed} failed.")
        .replace("{success}", String(success))
        .replace("{failed}", String(failed)),
      "error"
    );
  } else {
    setAttachmentMessage(
      tOr("attachment_sync_finished", "Sync finished: {count} completed.")
        .replace("{count}", String(success))
    );
  }
}

async function applyAttachmentSyncMode(mode){
  const nextMode = setAttachmentSyncMode(mode);
  if(nextMode === STORAGE_MODE_DRIVE){
    for(const row of attachmentsCache){
      if(normalizeAttachmentStatus(row.status) === ATTACHMENT_STATUS.LOCAL_ONLY && !row.driveFileId){
        // eslint-disable-next-line no-await-in-loop
        await upsertAttachmentRecord({
          ...row,
          status: ATTACHMENT_STATUS.LOCAL_ONLY,
          storageMode: STORAGE_MODE_DRIVE,
          pendingAction: ATTACHMENT_PENDING_ACTION.UPLOAD,
          lastError: ""
        });
      }
    }
  } else {
    for(const row of attachmentsCache){
      const status = normalizeAttachmentStatus(row.status);
      if((status === ATTACHMENT_STATUS.LOCAL_ONLY || status === ATTACHMENT_STATUS.SYNCING || status === ATTACHMENT_STATUS.ERROR) && !row.driveFileId){
        // eslint-disable-next-line no-await-in-loop
        await upsertAttachmentRecord({
          ...row,
          status: ATTACHMENT_STATUS.LOCAL_ONLY,
          storageMode: STORAGE_MODE_LOCAL,
          pendingAction: ATTACHMENT_PENDING_ACTION.NONE,
          lastError: ""
        });
      }
    }
  }
  renderAttachmentsList();
  if(nextMode === STORAGE_MODE_LOCAL){
    setAttachmentMessage(tOr("attachment_storage_local_mode", "Storage mode set to Local only."));
  } else {
    setAttachmentMessage(tOr("attachment_storage_drive_mode", "Storage mode set to Google Drive sync."));
  }
}

async function syncDriveProfileAndAttachmentsFromSettings(){
  if(driveManualSyncInFlight) return;
  const loggedIn = !!state.currentUser || isProfileSessionActive();
  if(!loggedIn){
    openSyncAccountRequiredModal();
    setLoginStatus(tOr("sync_sign_in_required_desc", "Sign in with Google before synchronizing."), "error");
    refreshStorageSyncUI();
    return;
  }
  if(!isDriveSyncEnabled()){
    setLoginStatus(tOr("attachment_drive_sync_disabled", "Drive sync is disabled. Select Google Drive sync in Settings."), "error");
    refreshStorageSyncUI();
    return;
  }
  const cooldownRemaining = getDriveManualSyncCooldownRemaining();
  if(cooldownRemaining > 0){
    setLoginStatus(`${tOr("next_sync", "Next sync")}: ${formatSyncCooldown(cooldownRemaining)}`, "info");
    refreshStorageSyncUI();
    return;
  }
  const connected = await ensureDriveConnection();
  if(!connected){
    setLoginStatus(tOr("attachment_connect_drive_first", "Connect Google Drive first, then sync again."), "error");
    refreshStorageSyncUI();
    return;
  }

  driveManualSyncInFlight = true;
  refreshStorageSyncUI();
  setSyncLoadingScreen(true, tOr("sync_progress_and_attachments_drive", "Synchronizing progress and attachments with Google Drive..."));
  try{
    if(!profileFileId || !userProfile){
      await loadOrCreateDriveProfile();
    } else {
      const remote = await driveDownloadFile(profileFileId);
      userProfile = mergeProfiles(userProfile, remote.doc);
      profileFileEtag = remote.etag || profileFileEtag;
      profileDirty = true;
    }

    syncLatinCourseProgressWithProfile();
    loadAnamnesisRegistryFromStorage();
    if(profileDirty){
      await saveUserProfileNow("manual_sync");
    }
    if(profileDirty){
      throw new Error("Profile sync could not be saved. Please retry.");
    }

    await syncAllAttachments();
    const syncedAt = nowIso();
    localStorage.setItem(DRIVE_MANUAL_SYNC_LAST_KEY, syncedAt);
    localStorage.setItem(ATTACHMENT_LAST_SYNC_KEY, syncedAt);
    setLoginStatus(tOr("sync_completed", "Sync completed."), "ok");
    if(anamnesisRegistryInitialized){
      renderAnamnesisPatientList();
      await loadAnamnesisForm();
    }
    renderQuizUI();
    if(flashcardsV2State.loaded){
      syncFlashcardsDashboard();
      renderFlashcardsPlayer();
    }
    refreshLabParametersUI();
  }catch(e){
    console.warn("Manual Drive sync failed:", e);
    setLoginStatus(`Error syncing with Drive: ${e.message || e}`, "error");
  }finally{
    driveManualSyncInFlight = false;
    setSyncLoadingScreen(false);
    refreshStorageSyncUI();
    updateAuthUI();
  }
}

async function initAttachmentsFeature(){
  await loadAttachmentsFromDb();
  renderAttachmentsList();

  const fileInput = document.getElementById("attachment-file-input");
  const inputModeSel = document.getElementById("attachment-input-mode");
  const manualSaveBtn = document.getElementById("attachment-manual-save-btn");
  const uploadBtn = document.getElementById("attachment-upload-btn");
  const listEl = document.getElementById("attachments-list");
  const previewClose = document.getElementById("attachment-preview-close");
  const previewOverlay = document.getElementById("attachment-preview-overlay");
  const localRadio = document.getElementById("storage-mode-local");
  const driveRadio = document.getElementById("storage-mode-drive");
  const connectBtn = document.getElementById("drive-connect-btn");
  const settingsSyncBtn = document.getElementById("drive-sync-now-btn");
  const entrySyncBtn = document.getElementById("entry-sync-now-btn");
  const syncAccountOverlay = document.getElementById("sync-account-required-overlay");
  const syncAccountClose = document.getElementById("sync-account-close");
  const syncAccountConnect = document.getElementById("sync-account-connect");

  if(uploadBtn && fileInput){
    uploadBtn.addEventListener("click", ()=> fileInput.click());
    fileInput.addEventListener("change", async ()=>{
      const files = fileInput.files;
      fileInput.value = "";
      await handleAttachmentFiles(files);
    });
  }
  if(inputModeSel){
    inputModeSel.addEventListener("change", ()=> refreshAttachmentInputModeUI());
  }
  if(manualSaveBtn){
    manualSaveBtn.addEventListener("click", async ()=>{
      await handleManualAttachmentCreate();
    });
  }
  if(listEl){
    listEl.addEventListener("click", async (event)=>{
      const target = event.target instanceof Element ? event.target.closest("button[data-action]") : null;
      if(!target) return;
      const action = String(target.getAttribute("data-action") || "");
      const id = String(target.getAttribute("data-id") || "");
      if(!id) return;
      if(action === "preview"){
        await openAttachmentPreview(id);
        return;
      }
      if(action === "remove"){
        await requestAttachmentRemoval(id);
        renderAttachmentsList();
        return;
      }
      if(action === "sync"){
        const connected = await ensureDriveConnection();
        if(!connected){
          setAttachmentMessage(tOr("attachment_connect_drive_first", "Connect Google Drive first, then sync again."), "error");
          refreshStorageSyncUI();
          return;
        }
        const ok = await syncAttachmentRecord(id);
        if(ok) localStorage.setItem(ATTACHMENT_LAST_SYNC_KEY, nowIso());
        renderAttachmentsList();
        setAttachmentMessage(
          ok
            ? tOr("attachment_sync_single_success", "Attachment synced.")
            : tOr("attachment_sync_single_failed", "Attachment sync failed."),
          ok ? "info" : "error"
        );
      }
    });
  }
  if(localRadio){
    localRadio.addEventListener("change", async ()=>{
      if(localRadio.checked) await applyAttachmentSyncMode(STORAGE_MODE_LOCAL);
      refreshStorageSyncUI();
    });
  }
  if(driveRadio){
    driveRadio.addEventListener("change", async ()=>{
      if(driveRadio.checked) await applyAttachmentSyncMode(STORAGE_MODE_DRIVE);
      refreshStorageSyncUI();
    });
  }
  if(connectBtn){
    connectBtn.addEventListener("click", async ()=>{
      const connected = await ensureDriveConnection();
      if(!connected){
        setAttachmentMessage(tOr("attachment_google_auth_started", "Google authorization started. Confirm access and then sync."));
      } else {
        await processDueAttachmentRetries();
      }
      refreshStorageSyncUI();
    });
  }
  if(settingsSyncBtn){
    settingsSyncBtn.addEventListener("click", async ()=>{ await syncDriveProfileAndAttachmentsFromSettings(); });
  }
  if(syncAccountClose){
    syncAccountClose.addEventListener("click", closeSyncAccountRequiredModal);
  }
  if(syncAccountOverlay){
    syncAccountOverlay.addEventListener("click", (event)=>{
      if(event.target === syncAccountOverlay) closeSyncAccountRequiredModal();
    });
    document.addEventListener("keydown", (event)=>{
      if(event.key === "Escape" && !syncAccountOverlay.classList.contains("hidden")){
        closeSyncAccountRequiredModal();
      }
    });
  }
  if(syncAccountConnect){
    syncAccountConnect.addEventListener("click", async ()=>{
      closeSyncAccountRequiredModal();
      await requestGoogleAccessTokenFromClick();
    });
  }
  if(entrySyncBtn){
    entrySyncBtn.addEventListener("click", async ()=>{ await syncAllAttachments(); });
  }
  if(previewClose){
    previewClose.addEventListener("click", ()=> closeAttachmentPreview());
  }
  if(previewOverlay){
    previewOverlay.addEventListener("click", (event)=>{
      if(event.target === previewOverlay) closeAttachmentPreview();
    });
  }

  const initialMode = getAttachmentSyncMode();
  setAttachmentSyncMode(initialMode);
  refreshAttachmentInputModeUI();
  if(initialMode === STORAGE_MODE_DRIVE && hasGoogleDriveAccess()){
    await processDueAttachmentRetries();
  }
  refreshStorageSyncUI();
}

// -------- Offline cache (localStorage) --------
function cacheKeyTerms(){ return "cache/user_terms"; }
function cacheKeyReview(){ return "cache/user_review"; }
function cacheKeyWrongTermsLog(){ return "cache/wrong_terms_log_v1"; }
function cacheKeyStarredState(){ return "cache/starred_terms_state_v1"; }
function cacheKeyReviewState(){ return "cache/review_list_state_v1"; }

function readJsonLS(key, fallback){
  try{ const s = localStorage.getItem(key); return s ? JSON.parse(s) : fallback; }
  catch(e){ return fallback; }
}
function writeJsonLS(key, val){ localStorage.setItem(key, JSON.stringify(val)); }

function deepClone(val){
  return JSON.parse(JSON.stringify(val));
}

function nowIso(){
  return new Date().toISOString();
}

function normalizeWhitespace(value){
  return String(value || "").replace(/\s+/g, " ").trim();
}

function displayCase(value){
  const text = normalizeWhitespace(value);
  if(!text) return "";
  return text.split(" ").map(part => {
    const p = String(part || "");
    if(!p) return "";
    if(p === p.toUpperCase() && p.length <= 3) return p;
    return p.charAt(0).toUpperCase() + p.slice(1).toLowerCase();
  }).join(" ");
}

function tokenizeText(value){
  return normalizeWhitespace(value)
    .toLowerCase()
    .split(/[^a-z0-9]+/i)
    .map(x => x.trim())
    .filter(Boolean);
}

function extractGermanArticle(value){
  const text = normalizeWhitespace(value);
  const m = text.match(/^(der|die|das)\s+(.+)$/i);
  if(!m) return { article: "", base: text };
  return {
    article: String(m[1] || "").toLowerCase(),
    base: normalizeWhitespace(m[2] || "")
  };
}

function defaultProfile(){
  const ts = nowIso();
  return {
    meta: {
      schema_version: 1,
      created_at: ts,
      updated_at: ts
    },
    terms: {},
    flashcards: {
      decks: {},
      cards: {},
      schedule: {},
      stats: {},
      v2_progress: {}
    },
    learning: {
      term_progress: {},
      quiz_sessions: [],
      mistakes: [],
      review_list: [],
      starred_state: { items: {} },
      review_state: { items: {} },
      custom_quizzes: { items: [] }
    },
    courses: {
      latin_progress: {}
    },
    anamnesis: {
      records: [],
      active_patient_id: ""
    },
    patient_trainer: {
      anonymous_user_id: "",
      sessions: []
    },
    settings: {}
  };
}

function ensureProfileShape(rawProfile){
  const base = defaultProfile();
  const merged = {
    ...base,
    ...(rawProfile && typeof rawProfile === "object" ? rawProfile : {})
  };
  merged.meta = {
    ...base.meta,
    ...(merged.meta && typeof merged.meta === "object" ? merged.meta : {})
  };
  merged.meta.schema_version = 1;
  merged.terms = merged.terms && typeof merged.terms === "object" ? merged.terms : {};
  merged.flashcards = {
    ...base.flashcards,
    ...(merged.flashcards && typeof merged.flashcards === "object" ? merged.flashcards : {})
  };
  merged.flashcards.decks = merged.flashcards.decks && typeof merged.flashcards.decks === "object" ? merged.flashcards.decks : {};
  merged.flashcards.cards = merged.flashcards.cards && typeof merged.flashcards.cards === "object" ? merged.flashcards.cards : {};
  merged.flashcards.schedule = merged.flashcards.schedule && typeof merged.flashcards.schedule === "object" ? merged.flashcards.schedule : {};
  merged.flashcards.stats = merged.flashcards.stats && typeof merged.flashcards.stats === "object" ? merged.flashcards.stats : {};
  merged.flashcards.v2_progress = merged.flashcards.v2_progress && typeof merged.flashcards.v2_progress === "object" ? merged.flashcards.v2_progress : {};
  merged.learning = {
    ...base.learning,
    ...(merged.learning && typeof merged.learning === "object" ? merged.learning : {})
  };
  merged.learning.term_progress = merged.learning.term_progress && typeof merged.learning.term_progress === "object" ? merged.learning.term_progress : {};
  merged.learning.quiz_sessions = Array.isArray(merged.learning.quiz_sessions) ? merged.learning.quiz_sessions : [];
  merged.learning.mistakes = Array.isArray(merged.learning.mistakes) ? merged.learning.mistakes : [];
  merged.learning.review_list = Array.isArray(merged.learning.review_list) ? merged.learning.review_list : [];
  merged.learning.starred_state = merged.learning.starred_state && typeof merged.learning.starred_state === "object" ? merged.learning.starred_state : { items: {} };
  merged.learning.review_state = merged.learning.review_state && typeof merged.learning.review_state === "object" ? merged.learning.review_state : { items: {} };
  merged.learning.custom_quizzes = merged.learning.custom_quizzes && typeof merged.learning.custom_quizzes === "object" ? merged.learning.custom_quizzes : { items: [] };
  if(!Array.isArray(merged.learning.custom_quizzes.items)) merged.learning.custom_quizzes.items = [];
  merged.courses = {
    ...base.courses,
    ...(merged.courses && typeof merged.courses === "object" ? merged.courses : {})
  };
  merged.courses.latin_progress = merged.courses.latin_progress && typeof merged.courses.latin_progress === "object" ? merged.courses.latin_progress : {};
  merged.anamnesis = merged.anamnesis && typeof merged.anamnesis === "object" ? merged.anamnesis : { records: [], active_patient_id: "" };
  if(!Array.isArray(merged.anamnesis.records)) merged.anamnesis.records = [];
  merged.anamnesis.active_patient_id = String(
    merged.anamnesis.active_patient_id ||
    merged.anamnesis.activePatientId ||
    ""
  ).trim();
  ensurePatientTrainerProfileShape(merged);
  merged.settings = merged.settings && typeof merged.settings === "object" ? merged.settings : {};
  return merged;
}

function isProfileSessionActive(){
  return !!(gAccessToken && userProfile && profileFileId);
}

function markProfileDirty(){
  if(!isProfileSessionActive()) return;
  userProfile = ensureProfileShape(userProfile);
  userProfile.meta.updated_at = nowIso();
  profileDirty = true;
}

function normalizeTimedSetState(raw){
  const out = { items: {} };
  if(raw && typeof raw === "object" && raw.items && typeof raw.items === "object"){
    for(const [id, ts] of Object.entries(raw.items)){
      if(!id) continue;
      out.items[String(id)] = String(ts || nowIso());
    }
  }
  return out;
}

function buildNormalizedTerm(rawInput){
  const raw = {
    latin: normalizeWhitespace(rawInput && (rawInput.latin || rawInput.latin_translation)),
    english: normalizeWhitespace(rawInput && (rawInput.english || rawInput.english_translation)),
    german: normalizeWhitespace(rawInput && (rawInput.german || rawInput.german_translation)),
    slovak: normalizeWhitespace(rawInput && (rawInput.slovak || rawInput.slovak_translation)),
    notes: normalizeWhitespace(rawInput && (rawInput.notes || rawInput.english_definition || rawInput.german_definition))
  };
  const de = extractGermanArticle(raw.german);
  const norm = {
    latin: displayCase(raw.latin),
    english: displayCase(raw.english),
    german: displayCase(raw.german),
    german_article: de.article,
    german_base: displayCase(de.base),
    slovak: displayCase(raw.slovak),
    notes: normalizeWhitespace(raw.notes)
  };
  const tokenSet = new Set();
  [
    raw.latin, raw.english, raw.german, raw.slovak, raw.notes,
    norm.latin, norm.english, norm.german, norm.german_base, norm.slovak
  ].forEach(text => {
    tokenizeText(text).forEach(tok => tokenSet.add(tok));
  });
  norm.tokens = [...tokenSet];
  return { raw, norm };
}

function profileTermsToArray(){
  if(!isProfileSessionActive()) return readJsonLS(cacheKeyTerms(), []);
  const out = [];
  for(const [termId, row] of Object.entries(userProfile.terms || {})){
    const item = row && typeof row === "object" ? row : {};
    const raw = item.raw && typeof item.raw === "object" ? item.raw : {};
    const norm = item.norm && typeof item.norm === "object" ? item.norm : {};
    out.push({
      id: String(termId || ""),
      english: String(norm.english || raw.english || raw.english_translation || "").trim(),
      german: String(norm.german || raw.german || raw.german_translation || "").trim(),
      slovak: String(norm.slovak || raw.slovak || raw.slovak_translation || "").trim(),
      latin: String(norm.latin || raw.latin || raw.latin_translation || "").trim(),
      notes: String(norm.notes || raw.notes || raw.english_definition || raw.german_definition || "").trim(),
      raw,
      norm,
      created_at: String(item.created_at || ""),
      updated_at: String(item.updated_at || "")
    });
  }
  out.sort((a, b)=> String(b.updated_at || "").localeCompare(String(a.updated_at || "")));
  return out;
}

function upsertProfileTermFromRow(row){
  if(!isProfileSessionActive()) return;
  const normalized = buildNormalizedTerm(row || {});
  const ts = nowIso();
  const providedId = normalizeWhitespace(row && row.id);
  const generatedId = providedId || (
    (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function")
      ? `term:${crypto.randomUUID()}`
      : `term:${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
  );
  const prev = userProfile.terms[generatedId] || {};
  userProfile.terms[generatedId] = {
    raw: normalized.raw,
    norm: normalized.norm,
    created_at: String(prev.created_at || ts),
    updated_at: ts
  };
  markProfileDirty();
}

function setProfileTermsFromArray(terms){
  if(!isProfileSessionActive()) return;
  const arr = Array.isArray(terms) ? terms : [];
  const next = {};
  for(const row of arr){
    const normalized = buildNormalizedTerm(row || {});
    const ts = nowIso();
    const providedId = normalizeWhitespace(row && row.id);
    const id = providedId || (
      (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function")
        ? `term:${crypto.randomUUID()}`
        : `term:${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
    );
    const prev = (userProfile.terms && userProfile.terms[id]) || {};
    next[id] = {
      raw: normalized.raw,
      norm: normalized.norm,
      created_at: String(prev.created_at || row.created_at || ts),
      updated_at: String(row.updated_at || ts)
    };
  }
  userProfile.terms = next;
  markProfileDirty();
}

function getLocalTerms(){
  return profileTermsToArray();
}

function setLocalTerms(terms){
  if(isProfileSessionActive()){
    setProfileTermsFromArray(terms);
    return;
  }
  writeJsonLS(cacheKeyTerms(), terms || []);
}

function getEntryHistoryDisplayTitle(term){
  if(!term || typeof term !== "object") return "Untitled term";
  return String(
    term.english ||
    term.latin ||
    term.german ||
    term.slovak ||
    (term.category_fields && Object.values(term.category_fields).find(v => String(v || "").trim())) ||
    "Untitled term"
  ).trim() || "Untitled term";
}

function renderEntryHistory(){
  const list = document.getElementById("entry-history-list");
  const count = document.getElementById("entry-history-count");
  if(!list) return;
  const terms = getLocalTerms();
  if(count) count.textContent = String(terms.length || 0);
  if(!terms.length){
    list.innerHTML = '<div class="muted">No saved terms yet.</div>';
    return;
  }
  list.innerHTML = terms.slice(0, 50).map(term => {
    const title = getEntryHistoryDisplayTitle(term);
    const dataset = String(term.source_dataset || term.category || "").trim();
    const updated = term.updated_at ? new Date(term.updated_at).toLocaleString() : "";
    return `
      <div class="entry-history-item">
        <div class="entry-history-copy">
          <strong>${escapeHTML(title)}</strong>
          <div class="small">${escapeHTML(dataset || "custom")} ${updated ? `| ${escapeHTML(updated)}` : ""}</div>
        </div>
        <button type="button" class="danger" data-entry-delete-id="${escapeHTML(String(term.id || ""))}">Remove</button>
      </div>
    `;
  }).join("");
}

async function deleteEntryHistoryItem(id){
  const targetId = String(id || "").trim();
  if(!targetId) return;
  const current = getLocalTerms();
  const hit = current.find(term => String(term && term.id || "") === targetId);
  if(!hit) return;
  const label = getEntryHistoryDisplayTitle(hit);
  if(!confirm(`Remove "${label}" from added terms history?`)) return;
  setLocalTerms(current.filter(term => String(term && term.id || "") !== targetId));
  if(isProfileSessionActive()){
    await saveUserProfileNow("delete_term");
  }
  renderEntryHistory();
}

function getLocalReview(){
  if(isProfileSessionActive()) return Array.isArray(userProfile.learning.review_list) ? userProfile.learning.review_list : [];
  return readJsonLS(cacheKeyReview(), []);
}

function setLocalReview(items){
  const rows = Array.isArray(items) ? items : [];
  if(isProfileSessionActive()){
    userProfile.learning.review_list = rows;
    markProfileDirty();
  } else {
    writeJsonLS(cacheKeyReview(), rows);
  }
  rebuildReviewListStateFromLocalReview();
}

function getWrongTermsLog(){
  if(isProfileSessionActive()) return Array.isArray(userProfile.learning.mistakes) ? userProfile.learning.mistakes : [];
  return readJsonLS(cacheKeyWrongTermsLog(), []);
}

function setWrongTermsLog(items){
  const list = Array.isArray(items) ? items.slice(-1000) : [];
  if(isProfileSessionActive()){
    userProfile.learning.mistakes = list;
    markProfileDirty();
    return;
  }
  writeJsonLS(cacheKeyWrongTermsLog(), list);
}

function appendWrongTermsLog(entry){
  if(!entry) return;
  const list = getWrongTermsLog();
  const normalized = {
    ...entry,
    term_id: String(entry.term_id || entry.termId || ""),
    at: String(entry.at || entry.timestamp || nowIso()),
    from: String(entry.from || entry.fromField || ""),
    to: String(entry.to || entry.toField || "")
  };
  list.push(normalized);
  setWrongTermsLog(list);
}

function getStarredTermsState(){
  if(isProfileSessionActive()){
    return normalizeTimedSetState(userProfile.learning.starred_state || { items: {} });
  }
  return normalizeTimedSetState(readJsonLS(cacheKeyStarredState(), { items: {} }));
}

function setStarredTermsState(stateObj){
  const normalized = normalizeTimedSetState(stateObj);
  if(isProfileSessionActive()){
    userProfile.learning.starred_state = normalized;
    markProfileDirty();
    return;
  }
  writeJsonLS(cacheKeyStarredState(), normalized);
}

function markStarredTermState(termId, timestamp){
  const id = String(termId || "").trim();
  if(!id) return;
  const stateObj = getStarredTermsState();
  stateObj.items[id] = String(timestamp || nowIso());
  setStarredTermsState(stateObj);
}

function getReviewListState(){
  if(isProfileSessionActive()){
    return normalizeTimedSetState(userProfile.learning.review_state || { items: {} });
  }
  return normalizeTimedSetState(readJsonLS(cacheKeyReviewState(), { items: {} }));
}

function setReviewListState(stateObj){
  const normalized = normalizeTimedSetState(stateObj);
  if(isProfileSessionActive()){
    userProfile.learning.review_state = normalized;
    markProfileDirty();
    return;
  }
  writeJsonLS(cacheKeyReviewState(), normalized);
}

function reviewItemIdFromRow(row){
  if(!row) return "";
  if(row.user_term_id) return `user:${row.user_term_id}`;
  if(row.base_term_key) return String(row.base_term_key);
  return "";
}

function rebuildReviewListStateFromLocalReview(){
  const stateObj = getReviewListState();
  const now = nowIso();
  for(const row of getLocalReview()){
    const id = reviewItemIdFromRow(row);
    if(!id) continue;
    if(!stateObj.items[id]) stateObj.items[id] = now;
  }
  setReviewListState(stateObj);
}



// --- Utilities: async file loader ---
async function loadFile(filename) {
  const response = await fetch(filename);
  if(!response.ok){
    throw new Error(`Failed to load ${filename}: ${response.status}`);
  }
  return response.text();
}

function stripEtag(value){
  return String(value || "").replace(/^W\//, "").replace(/^"(.*)"$/, "$1").trim();
}

function profileTimeMs(value){
  const ms = new Date(String(value || "")).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function getTermProgressBucket(doc){
  const profile = ensureProfileShape(doc);
  const learning = profile.learning;
  if(!learning.term_progress || typeof learning.term_progress !== "object"){
    learning.term_progress = {};
  }
  if(!learning.term_progress.terms || typeof learning.term_progress.terms !== "object"){
    learning.term_progress.terms = {};
  }
  return learning.term_progress;
}

function mergeByUpdatedAt(localRow, remoteRow){
  const l = localRow && typeof localRow === "object" ? localRow : null;
  const r = remoteRow && typeof remoteRow === "object" ? remoteRow : null;
  if(!l && !r) return null;
  if(!l) return deepClone(r);
  if(!r) return deepClone(l);
  const lt = profileTimeMs(l.updated_at || l.updatedAt || l.last_seen);
  const rt = profileTimeMs(r.updated_at || r.updatedAt || r.last_seen);
  return deepClone(lt >= rt ? l : r);
}

function mergeProfiles(localProfileDoc, remoteProfileDoc){
  const local = ensureProfileShape(localProfileDoc);
  const remote = ensureProfileShape(remoteProfileDoc);
  const merged = ensureProfileShape(remote);

  const localTerms = local.terms || {};
  const remoteTerms = remote.terms || {};
  const termKeys = new Set([...Object.keys(remoteTerms), ...Object.keys(localTerms)]);
  const nextTerms = {};
  for(const key of termKeys){
    const row = mergeByUpdatedAt(localTerms[key], remoteTerms[key]);
    if(row) nextTerms[key] = row;
  }
  merged.terms = nextTerms;

  const localProg = getTermProgressBucket(local).terms || {};
  const remoteProg = getTermProgressBucket(remote).terms || {};
  const progKeys = new Set([...Object.keys(remoteProg), ...Object.keys(localProg)]);
  const nextProg = {};
  for(const key of progKeys){
    const l = localProg[key];
    const r = remoteProg[key];
    if(!l) nextProg[key] = deepClone(r);
    else if(!r) nextProg[key] = deepClone(l);
    else {
      const ll = profileTimeMs(l.last_seen || l.updatedAt || l.updated_at);
      const rr = profileTimeMs(r.last_seen || r.updatedAt || r.updated_at);
      nextProg[key] = deepClone(ll >= rr ? l : r);
    }
  }
  getTermProgressBucket(merged).terms = nextProg;

  const mistakes = [];
  const seenMistake = new Set();
  for(const row of [...(remote.learning.mistakes || []), ...(local.learning.mistakes || [])]){
    if(!row || typeof row !== "object") continue;
    const key = [
      String(row.term_id || row.termId || ""),
      String(row.at || row.timestamp || ""),
      String(row.from || row.fromField || ""),
      String(row.to || row.toField || "")
    ].join("|");
    if(!key || seenMistake.has(key)) continue;
    seenMistake.add(key);
    mistakes.push(row);
  }
  merged.learning.mistakes = mistakes.slice(-3000);

  const mergeObjectMap = (remoteMap, localMap)=>{
    const out = { ...(remoteMap || {}) };
    for(const [key, value] of Object.entries(localMap || {})){
      const hit = out[key];
      if(!hit){
        out[key] = deepClone(value);
        continue;
      }
      const winner = mergeByUpdatedAt(value, hit);
      out[key] = winner === null ? deepClone(hit) : winner;
    }
    return out;
  };

  merged.flashcards.decks = mergeObjectMap(remote.flashcards.decks, local.flashcards.decks);
  merged.flashcards.cards = mergeObjectMap(remote.flashcards.cards, local.flashcards.cards);
  merged.flashcards.schedule = mergeObjectMap(remote.flashcards.schedule, local.flashcards.schedule);
  merged.flashcards.v2_progress = { ...(remote.flashcards.v2_progress || {}), ...(local.flashcards.v2_progress || {}) };
  merged.flashcards.stats = { ...(remote.flashcards.stats || {}), ...(local.flashcards.stats || {}) };
  merged.courses.latin_progress = mergeObjectMap(remote.courses.latin_progress, local.courses.latin_progress);

  merged.learning.review_list = [...(remote.learning.review_list || [])];
  for(const row of (local.learning.review_list || [])){
    const key = `${row && row.base_term_key || ""}|${row && row.base_dataset || ""}|${row && row.user_term_id || ""}`;
    const exists = merged.learning.review_list.some(x => `${x && x.base_term_key || ""}|${x && x.base_dataset || ""}|${x && x.user_term_id || ""}` === key);
    if(!exists) merged.learning.review_list.push(row);
  }
  merged.learning.quiz_sessions = [...(remote.learning.quiz_sessions || []), ...(local.learning.quiz_sessions || [])]
    .sort((a, b)=> profileTimeMs(b && b.finishedAt) - profileTimeMs(a && a.finishedAt))
    .slice(0, 200);
  merged.learning.custom_quizzes = {
    items: [...(remote.learning.custom_quizzes && remote.learning.custom_quizzes.items || [])]
  };
  for(const row of (local.learning.custom_quizzes && local.learning.custom_quizzes.items || [])){
    const id = String(row && row.quizId || "");
    if(!id) continue;
    const idx = merged.learning.custom_quizzes.items.findIndex(x => x && String(x.quizId || "") === id);
    if(idx < 0) merged.learning.custom_quizzes.items.push(row);
    else merged.learning.custom_quizzes.items[idx] = mergeByUpdatedAt(row, merged.learning.custom_quizzes.items[idx]) || row;
  }
  merged.learning.starred_state = normalizeTimedSetState({
    items: {
      ...((remote.learning.starred_state && remote.learning.starred_state.items) || {}),
      ...((local.learning.starred_state && local.learning.starred_state.items) || {})
    }
  });
  merged.learning.review_state = normalizeTimedSetState({
    items: {
      ...((remote.learning.review_state && remote.learning.review_state.items) || {}),
      ...((local.learning.review_state && local.learning.review_state.items) || {})
    }
  });

  merged.anamnesis = mergeAnamnesisRegistryStates(local.anamnesis, remote.anamnesis);
  merged.anamnesis.active_patient_id = String(merged.anamnesis.activePatientId || "").trim();
  delete merged.anamnesis.activePatientId;

  mergePatientTrainerProfiles(merged, local);

  merged.settings = {
    ...(remote.settings || {}),
    ...(local.settings || {})
  };

  merged.meta.created_at = String(remote.meta.created_at || local.meta.created_at || nowIso());
  merged.meta.updated_at = nowIso();
  merged.meta.schema_version = 1;
  return merged;
}

function toMultipartRelated({ metadata, content }){
  const boundary = `mdict_${Math.random().toString(36).slice(2)}`;
  const body = [
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(metadata),
    `--${boundary}`,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify(content),
    `--${boundary}--`
  ].join("\r\n");
  return { boundary, body };
}

async function driveFetch(url, opts = {}){
  if(!gAccessToken) throw new Error("Google access token missing.");
  const options = opts || {};
  const allowStatuses = Array.isArray(options.allowStatuses) ? options.allowStatuses : [];
  const headers = {
    Authorization: `Bearer ${gAccessToken}`,
    ...(options.headers || {})
  };
  const res = await fetch(url, {
    method: options.method || "GET",
    headers,
    body: options.body
  });
  if(res.ok || allowStatuses.includes(res.status)) return res;
  let detail = "";
  try{
    const err = await res.json();
    detail = err && err.error && err.error.message ? String(err.error.message) : "";
  }catch(e){}
  throw new Error(`Drive request failed (${res.status})${detail ? `: ${detail}` : ""}`);
}

async function driveFindProfileFile(){
  const q = encodeURIComponent("name='profile.json' and trashed=false");
  const urls = [
    `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime,etag)`,
    `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)`
  ];
  for(const url of urls){
    try{
      const res = await driveFetch(url);
      const json = await res.json();
      const files = Array.isArray(json && json.files) ? json.files : [];
      const hit = files.find(f => String(f && f.name || "") === "profile.json");
      if(hit) return {
        id: String(hit.id || ""),
        etag: String(hit.etag || ""),
        modifiedTime: String(hit.modifiedTime || "")
      };
      return null;
    }catch(e){
      if(url === urls[urls.length - 1]) throw e;
    }
  }
  return null;
}

async function driveCreateProfileFile(profileDoc){
  const metadata = { name: "profile.json", parents: ["appDataFolder"], mimeType: "application/json" };
  const multipart = toMultipartRelated({ metadata, content: profileDoc });
  try{
    const res = await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,etag", {
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${multipart.boundary}`
      },
      body: multipart.body
    });
    const data = await res.json();
    return {
      id: String(data && data.id || ""),
      etag: String(data && data.etag || stripEtag(res.headers.get("ETag")) || "")
    };
  }catch(e){
    const res = await driveFetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", {
      method: "POST",
      headers: {
        "Content-Type": `multipart/related; boundary=${multipart.boundary}`
      },
      body: multipart.body
    });
    const data = await res.json();
    return {
      id: String(data && data.id || ""),
      etag: String(stripEtag(res.headers.get("ETag")) || "")
    };
  }
}

async function driveGetFileMeta(fileId){
  const id = encodeURIComponent(String(fileId || "").trim());
  try{
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,modifiedTime,etag`);
    const data = await res.json();
    return {
      id: String(data && data.id || ""),
      etag: String(data && data.etag || stripEtag(res.headers.get("ETag")) || ""),
      modifiedTime: String(data && data.modifiedTime || "")
    };
  }catch(e){
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,modifiedTime`);
    const data = await res.json();
    return {
      id: String(data && data.id || ""),
      etag: String(stripEtag(res.headers.get("ETag")) || ""),
      modifiedTime: String(data && data.modifiedTime || "")
    };
  }
}

async function driveDownloadFile(fileId){
  const id = encodeURIComponent(String(fileId || "").trim());
  const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`);
  const doc = await res.json();
  const meta = await driveGetFileMeta(fileId);
  return {
    doc: ensureProfileShape(doc),
    etag: String(meta.etag || stripEtag(res.headers.get("ETag")) || "")
  };
}

async function driveUpdateProfileFile(fileId, profileDoc, etag){
  const id = encodeURIComponent(String(fileId || "").trim());
  const metadata = { name: "profile.json", mimeType: "application/json" };
  const multipart = toMultipartRelated({ metadata, content: profileDoc });
  const headers = {
    "Content-Type": `multipart/related; boundary=${multipart.boundary}`
  };
  const cleanEtag = stripEtag(etag);
  if(cleanEtag) headers["If-Match"] = `"${cleanEtag}"`;
  try{
    const res = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=multipart&fields=id,etag`, {
      method: "PATCH",
      headers,
      body: multipart.body,
      allowStatuses: [412]
    });
    if(res.status === 412){
      return { conflict: true, etag: "" };
    }
    const data = await res.json();
    return {
      conflict: false,
      etag: String(data && data.etag || stripEtag(res.headers.get("ETag")) || "")
    };
  }catch(e){
    const res = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${id}?uploadType=multipart&fields=id`, {
      method: "PATCH",
      headers,
      body: multipart.body,
      allowStatuses: [412]
    });
    if(res.status === 412){
      return { conflict: true, etag: "" };
    }
    return {
      conflict: false,
      etag: String(stripEtag(res.headers.get("ETag")) || "")
    };
  }
}

function startProfileAutosave(){
  if(profileAutosaveTimer) clearInterval(profileAutosaveTimer);
  profileAutosaveTimer = setInterval(()=>{
    if(profileDirty){
      saveUserProfileNow("autosave");
    }
  }, 60000);
}

function stopProfileAutosave(){
  if(profileAutosaveTimer){
    clearInterval(profileAutosaveTimer);
    profileAutosaveTimer = null;
  }
}

function stopAnamnesisProfileSave(){
  if(anamnesisProfileSaveTimer){
    clearTimeout(anamnesisProfileSaveTimer);
    anamnesisProfileSaveTimer = null;
  }
}

function scheduleAnamnesisProfileSave(delayMs = 1800){
  if(!isProfileSessionActive()) return;
  stopAnamnesisProfileSave();
  anamnesisProfileSaveTimer = setTimeout(()=>{
    anamnesisProfileSaveTimer = null;
    if(profileDirty){
      saveUserProfileNow("anamnesis");
    }
  }, Math.max(250, Number(delayMs) || 1800));
}

async function saveUserProfileNow(reason = "manual"){
  if(!isProfileSessionActive() || !profileDirty || !profileFileId) return;
  if(profileSaveInFlight){
    profileSaveQueued = true;
    return;
  }
  profileSaveInFlight = true;
  try{
    userProfile = ensureProfileShape(userProfile);
    syncPatientTrainerHistoryWithProfile(userProfile, { claimGuestSessions: false });
    userProfile.meta.updated_at = nowIso();
    let saveRes = await driveUpdateProfileFile(profileFileId, userProfile, profileFileEtag);
    if(saveRes.conflict){
      const remote = await driveDownloadFile(profileFileId);
      userProfile = mergeProfiles(userProfile, remote.doc);
      profileFileEtag = remote.etag || profileFileEtag;
      saveRes = await driveUpdateProfileFile(profileFileId, userProfile, profileFileEtag);
      if(saveRes.conflict){
        throw new Error("Cloud profile changed during save. Please retry.");
      }
    }
    if(saveRes.etag) profileFileEtag = saveRes.etag;
    profileDirty = false;
    if(!["autosave", "anamnesis", "signin_merge", "queued"].includes(String(reason || ""))){
      setLoginStatus("Profile saved.", "ok");
    }
  }catch(e){
    console.warn("Profile save failed:", e);
    setLoginStatus(`Error saving profile: ${e.message || e}`, "error");
  }finally{
    profileSaveInFlight = false;
    if(profileSaveQueued){
      profileSaveQueued = false;
      if(profileDirty){
        saveUserProfileNow("queued");
      }
    }
  }
}

async function loadOrCreateDriveProfile(){
  const existing = await driveFindProfileFile();
  if(!existing){
    userProfile = ensureProfileShape(defaultProfile());
    const created = await driveCreateProfileFile(userProfile);
    if(!created.id){
      throw new Error("Failed to create profile.json in appDataFolder.");
    }
    profileFileId = created.id;
    profileFileEtag = created.etag || "";
    profileDirty = false;
    return userProfile;
  }
  if(!existing.id){
    throw new Error("Google Drive returned an invalid profile file id.");
  }
  profileFileId = existing.id;
  const downloaded = await driveDownloadFile(existing.id);
  profileFileEtag = downloaded.etag || stripEtag(existing.etag) || "";
  userProfile = ensureProfileShape(downloaded.doc);
  profileDirty = false;
  return userProfile;
}

async function handleGoogleTokenResponse(resp){
  console.log("GOOGLE TOKEN CALLBACK:", resp);
  console.log("[AUTH] token callback resp:", resp);
  if(resp && resp.error){
    console.error("Google sign-in error:", resp.error, resp.error_description || "");
    setLoginStatus(`Error: ${resp.error_description || resp.error || "Google sign-in failed."}`, "error");
    gAuthInFlight = false;
    return;
  }
  if(!resp || !resp.access_token){
    console.error("No access token returned");
    setLoginStatus("Error: No access token returned.", "error");
    gAuthInFlight = false;
    return;
  }
  gAccessToken = String(resp.access_token || "").trim();
  const expiresIn = Number(resp && resp.expires_in || 0);
  gTokenExpiresAt = expiresIn > 0 ? (Date.now() + expiresIn * 1000) : 0;
  try{
    setSyncLoadingScreen(true, tOr("sync_progress_drive", "Synchronizing study progress with Google Drive..."));
    console.log("[AUTH] got access token, loading Drive profile...");
    await loadOrCreateDriveProfile();
    syncPatientTrainerHistoryWithProfile(userProfile);
    markProfileDirty();
    syncLatinCourseProgressWithProfile();
    loadAnamnesisRegistryFromStorage();
    if(getAttachmentSyncMode() !== STORAGE_MODE_DRIVE){
      await applyAttachmentSyncMode(STORAGE_MODE_DRIVE);
    }
    refreshStorageSyncUI();
    if(profileDirty){
      await saveUserProfileNow("signin_merge");
    }
    if(profileDirty){
      throw new Error("Profile sync could not be saved. Please retry.");
    }
    const syncedAt = nowIso();
    localStorage.setItem(DRIVE_MANUAL_SYNC_LAST_KEY, syncedAt);
    localStorage.setItem(ATTACHMENT_LAST_SYNC_KEY, syncedAt);
    const about = await driveLoadCurrentUser().catch(()=> ({ displayName: "", emailAddress: "" }));
    const profileLang = normalizeLanguage((userProfile && userProfile.settings && userProfile.settings.app_language) || state.language);
    const profileTextSize = String((userProfile && userProfile.settings && userProfile.settings.text_size) || (localStorage.getItem(TEXT_SIZE_KEY) || "4"));
    const profileTheme = normalizeTheme((userProfile && userProfile.settings && userProfile.settings.app_theme) || localStorage.getItem(APP_THEME_KEY) || "light");
    await setLanguage(profileLang);
    applyTextSize(profileTextSize);
    syncTextSizeForViewport({ force: true });
    applyTheme(profileTheme, { persist: true });
    const sizeSlider = document.getElementById("text-size-slider");
    if(sizeSlider) sizeSlider.value = profileTextSize;
    state.currentUser = about.displayName || about.emailAddress || tOr("auth_google_user", "Google user");
    state.currentUserEmail = about.emailAddress || "";
    establishAiSession(gAccessToken).catch(error => console.warn("AI quota session could not be established:", error?.message || error));
    updateAuthUI();
    refreshStorageSyncUI();
    startProfileAutosave();
    setLoginStatus(tOr("auth_profile_loaded", "Profile loaded."), "ok");
    showScreen("screen-submenu");
    renderQuizUI();
    if(flashcardsV2State.loaded){
      syncFlashcardsDashboard();
      renderFlashcardsPlayer();
    }
    if(anamnesisRegistryInitialized){
      renderAnamnesisPatientList();
      await loadAnamnesisForm();
    }
    refreshLabParametersUI();
  }catch(e){
    console.warn("Google sign-in failed:", e);
    setLoginStatus(`Error: ${e.message || e}`, "error");
  }finally{
    setSyncLoadingScreen(false);
    gAuthInFlight = false;
  }
}

function initGoogleTokenClient(){
  if(gTokenClient) return gTokenClient;
  if(!(window.google && google.accounts && google.accounts.oauth2)){
    throw new Error("Google Identity Services script not loaded.");
  }
  const clientId = String(GOOGLE_CLIENT_ID || "").trim();
  if(!clientId){
    throw new Error("GOOGLE_CLIENT_ID is empty.");
  }
  gTokenClient = google.accounts.oauth2.initTokenClient({
    client_id: clientId,
    scope: GOOGLE_SCOPES,
    callback: (resp) => {
      void handleGoogleTokenResponse(resp);
    }
  });
  return gTokenClient;
}

async function driveLoadCurrentUser(){
  const res = await driveFetch("https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress)");
  const data = await res.json();
  const user = data && data.user ? data.user : {};
  return {
    displayName: String(user.displayName || "").trim(),
    emailAddress: String(user.emailAddress || "").trim()
  };
}

async function requestGoogleAccessTokenFromClick(){
  console.log("[AUTH] signInWithGoogleDrive start");
  if(gAuthInFlight) return;
  gAuthInFlight = true;
  clearLoginStatus();
  setLoginStatus(tOr("auth_connecting", "Connecting..."), "info");
  try{
    await ensureGisScriptLoaded();
    initGoogleTokenClient();
    console.log("[AUTH] requestAccessToken() called. userActivation expected.");
    gTokenClient.requestAccessToken({ prompt: "consent" });
  }catch(e){
    gAuthInFlight = false;
    setLoginStatus(`Error: ${e.message || e}`, "error");
  }
}

function wireGoogleBtnOnce(){
  if(googleBtnWired) return;
  googleBtnWired = true;
  const btn = document.getElementById("btn-google-drive");
  if(!btn){
    console.warn("Missing element: btn-google-drive");
    return;
  }
  btn.addEventListener("click", () => {
    requestGoogleAccessTokenFromClick();
  });
}

async function signOutGoogleDrive(){
  if(profileDirty){
    await saveUserProfileNow("signout");
  }
  stopAnamnesisProfileSave();
  const token = gAccessToken;
  gAccessToken = "";
  gTokenExpiresAt = 0;
  gAuthInFlight = false;
  userProfile = null;
  profileFileId = "";
  profileFileEtag = "";
  profileDirty = false;
  profileSaveQueued = false;
  profileSaveInFlight = false;
  stopProfileAutosave();
  state.currentUser = null;
  state.currentUserEmail = null;
  clearActivePatientTrainerAccountId();
  clearAiSessionToken();
  if(typeof quizLastFinishedState !== "undefined") quizLastFinishedState = null;
  if(typeof flashcardsV2State !== "undefined" && flashcardsV2State && flashcardsV2State.session){
    flashcardsV2State.session.deck = [];
    flashcardsV2State.session.index = 0;
    flashcardsV2State.session.revealed = false;
    flashcardsV2State.session.completed = false;
    flashcardsV2State.session.completedCount = 0;
    flashcardsV2State.session.initialCount = 0;
    flashcardsV2State.session.querySnapshot = null;
  }
  if(token && window.google && google.accounts && google.accounts.oauth2 && typeof google.accounts.oauth2.revoke === "function"){
    try{ google.accounts.oauth2.revoke(token, ()=>{}); }catch(e){}
  }
  updateAuthUI();
  try{ renderQuizUI(); }catch(e){}
  try{
    if(typeof renderFlashcardsPlayer === "function") renderFlashcardsPlayer();
    if(typeof syncFlashcardsDashboard === "function") syncFlashcardsDashboard();
  }catch(e){}
  setLoginStatus(tOr("auth_signed_out", "Signed out."), "info");
}

// --- Utilities: robust CSV parser for quoted fields (RFC4180-ish) ---
// --- Translation loader ---
const translations = {};
const anamnesisDictionary = new Map();
const anamnesisDictionaryById = new Map();
const anamnesisTextNodes = new WeakMap();
const BUILTIN_TRANSLATION_FALLBACKS = {
  English: {
    dataset_anatomy: "Anatomy",
    study_anatomy_questions: "Anatomy questions",
    dataset_physiology: "Physiology",
    dataset_latin_abbreviations: "Latin abbreviations",
    dataset_latin_greek: "Latin-Greek synonyms",
    dataset_latin_remedies: "Remedies",
    dataset_latin_units: "Latin units",
    dataset_muscles: "Muscles",
    courses: "Courses",
    submenu_desc_courses: "Open structured medical Latin lessons.",
    courses_kicker: "Course library",
    courses_intro: "Choose a medical Latin learning track.",
    courses_choose_track: "Choose a language track",
    courses_open_track: "Open course",
    courses_current_lesson: "Current lesson",
    courses_back_to_courses: "Courses",
    courses_completed: "Completed",
    courses_streak: "Session score",
    courses_lessons: "Course lessons",
    courses_reset: "Reset course",
    courses_lesson_progress: "Lesson progress",
    courses_start_lesson: "Start lesson",
    courses_statistics: "Statistics",
    courses_repository_chart: "Repository chart",
    courses_unit_one_profile: "1st declension profile",
    courses_focus: "Focus",
    courses_training: "Training",
    courses_theory: "Theory",
    courses_test: "Test",
    courses_complete_theory: "Complete theory",
    courses_read_button: "Read aloud",
    courses_speech_unavailable: "Read aloud is not available in this browser.",
    courses_check: "Check",
    courses_next: "Next",
    courses_lesson: "Lesson",
    courses_drop_here: "Drop here",
    courses_done_title: "Lesson complete",
    courses_done_copy: "Nice work. The next lesson is now unlocked.",
    courses_answer_first: "Fill in an answer first.",
    courses_correct: "Correct. Keep going.",
    courses_try_again: "Not quite. The highlighted answer shows what to fix.",
    courses_reset_confirm: "Reset all course progress?",
    courses_show_only: "Show only",
    courses_all_parts_of_speech: "All parts of speech",
    courses_color_by_part_of_speech: "Color by part of speech",
    courses_color_intensity: "Color intensity",
    courses_color_level_1: "Low",
    courses_color_level_2: "Medium",
    courses_color_level_3: "High",
    latin_pos_noun: "Nouns",
    latin_pos_adjective: "Adjectives",
    latin_pos_preposition: "Prepositions",
    latin_pos_conjunction: "Conjunctions",
    field_normal_range_units: "Normal range and units",
    latin_search_notes: "Notes"
  },
  Deutsch: {
    dataset_anatomy: "Anatomie",
    study_anatomy_questions: "Anatomie-Fragen",
    dataset_physiology: "Physiologie",
    dataset_latin_abbreviations: "Lateinische Abkuerzungen",
    dataset_latin_greek: "Lateinisch-griechische Synonyme",
    dataset_latin_remedies: "Heilmittel",
    dataset_latin_units: "Lateinische Lektionen",
    dataset_muscles: "Muskeln",
    courses: "Kurse",
    submenu_desc_courses: "Oeffnen Sie strukturierte medizinische Lateinlektionen.",
    courses_kicker: "Kursbibliothek",
    courses_intro: "Waehlen Sie einen Lernpfad fuer medizinisches Latein.",
    courses_choose_track: "Sprachstrecke waehlen",
    courses_open_track: "Kurs oeffnen",
    courses_current_lesson: "Aktuelle Lektion",
    courses_back_to_courses: "Kurse",
    courses_completed: "Abgeschlossen",
    courses_streak: "Sitzungsergebnis",
    courses_lessons: "Kurslektionen",
    courses_reset: "Kurs zuruecksetzen",
    courses_lesson_progress: "Lektionsfortschritt",
    courses_start_lesson: "Lektion starten",
    courses_statistics: "Statistik",
    courses_repository_chart: "Repository-Diagramm",
    courses_unit_one_profile: "Profil der 1. Deklination",
    courses_focus: "Fokus",
    courses_training: "Training",
    courses_theory: "Theorie",
    courses_test: "Test",
    courses_complete_theory: "Theorie abschliessen",
    courses_read_button: "Vorlesen",
    courses_speech_unavailable: "Vorlesen ist in diesem Browser nicht verfuegbar.",
    courses_check: "Pruefen",
    courses_next: "Weiter",
    courses_lesson: "Lektion",
    courses_drop_here: "Hier ablegen",
    courses_done_title: "Lektion abgeschlossen",
    courses_done_copy: "Gute Arbeit. Die naechste Lektion ist jetzt freigeschaltet.",
    courses_answer_first: "Fuellen Sie zuerst eine Antwort ein.",
    courses_correct: "Richtig. Weiter so.",
    courses_try_again: "Nicht ganz. Die markierte Antwort zeigt, was korrigiert werden muss.",
    courses_reset_confirm: "Den gesamten Kursfortschritt zuruecksetzen?",
    courses_show_only: "Nur anzeigen",
    courses_all_parts_of_speech: "Alle Wortarten",
    courses_color_by_part_of_speech: "Nach Wortart faerben",
    courses_color_intensity: "Farbintensitaet",
    courses_color_level_1: "Niedrig",
    courses_color_level_2: "Mittel",
    courses_color_level_3: "Hoch",
    latin_pos_noun: "Substantive",
    latin_pos_adjective: "Adjektive",
    latin_pos_preposition: "Praepositionen",
    latin_pos_conjunction: "Konjunktionen",
    field_normal_range_units: "Referenzbereich und Einheiten",
    latin_search_notes: "Notizen"
  },
  Slovensky: {
    dataset_anatomy: "Anatomia",
    study_anatomy_questions: "Otázky z anatómie",
    dataset_physiology: "Fyziologia",
    dataset_latin_abbreviations: "Latinske skratky",
    dataset_latin_greek: "Latinsko-grecke synonyma",
    dataset_latin_remedies: "Lieciva",
    dataset_latin_units: "Latinske lekcie",
    dataset_muscles: "Svaly",
    courses: "Kurzy",
    submenu_desc_courses: "Otvorte strukturovane lekcie medicinskej latinciny.",
    courses_kicker: "Kniznica kurzov",
    courses_intro: "Vyberte si studijny program medicinskej latinciny.",
    courses_choose_track: "Vyberte si kurz",
    courses_open_track: "Otvori\u0165 kurz",
    courses_current_lesson: "Aktu\u00e1lna lekcia",
    courses_back_to_courses: "Kurzy",
    courses_completed: "Dokon\u010den\u00e9",
    courses_streak: "Sk\u00f3re rel\u00e1cie",
    courses_lessons: "Lekcie kurzu",
    courses_reset: "Resetova\u0165 kurz",
    courses_lesson_progress: "Postup v lekcii",
    courses_start_lesson: "Spusti\u0165 lekciu",
    courses_statistics: "\u0160tatistiky",
    courses_repository_chart: "Graf repozitara",
    courses_unit_one_profile: "Profil 1. deklin\u00e1cie",
    courses_focus: "Zameranie",
    courses_training: "Tr\u00e9ning",
    courses_theory: "Te\u00f3ria",
    courses_test: "Test",
    courses_complete_theory: "Dokon\u010di\u0165 te\u00f3riu",
    courses_read_button: "Pre\u010d\u00edta\u0165 nahlas",
    courses_speech_unavailable: "Hlasov\u00e9 \u010d\u00edtanie nie je v tomto prehliada\u010di dostupn\u00e9.",
    courses_check: "Skontrolova\u0165",
    courses_next: "\u010ealej",
    courses_lesson: "Lekcia",
    courses_drop_here: "Potiahni sem",
    courses_done_title: "Lekcia dokon\u010den\u00e1",
    courses_done_copy: "Dobr\u00e1 pr\u00e1ca. \u010eal\u0161ia lekcia je odomknut\u00e1.",
    courses_answer_first: "Najprv vypl\u0148 odpove\u010f.",
    courses_correct: "Spr\u00e1vne. Pokra\u010duj.",
    courses_try_again: "E\u0161te nie. Zv\u00fdraznen\u00e1 odpove\u010f ukazuje, \u010do treba opravi\u0165.",
    courses_reset_confirm: "Resetova\u0165 cel\u00fd postup v kurze?",
    courses_show_only: "Zobrazi\u0165 iba",
    courses_all_parts_of_speech: "V\u0161etky slovn\u00e9 druhy",
    courses_color_by_part_of_speech: "Farbi\u0165 pod\u013ea slovn\u00e9ho druhu",
    courses_color_intensity: "Intenzita farby",
    courses_color_level_1: "Jemn\u00e1",
    courses_color_level_2: "Stredn\u00e1",
    courses_color_level_3: "Siln\u00e1",
    latin_pos_noun: "Substant\u00edva",
    latin_pos_adjective: "Adjekt\u00edva",
    latin_pos_preposition: "Predlo\u017eky",
    latin_pos_conjunction: "Spojky",
    field_normal_range_units: "Norm\u00e1lne rozmedzie a jednotky",
    latin_search_notes: "Pozn\u00e1mky"
  }
};
const ANAMNESIS_DICTIONARY_CANDIDATE_GROUPS = [
  [
    resolveBundledDataUrl("app_language/anamnesis_internal.csv"),
    "data/app_language/anamnesis_internal.csv"
  ],
  [
    resolveBundledDataUrl("app_language/anamnesis_pediatrics.csv"),
    "data/app_language/anamnesis_pediatrics.csv"
  ]
];


const ANAMNESIS_QUESTION_PROMPT_CANDIDATES = [
  resolveBundledDataUrl("app_language/anamnesis_question_prompts.csv"),
  "data/app_language/anamnesis_question_prompts.csv"
];
const anamnesisQuestionPromptMap = new Map();
const anamnesisQuestionPromptState = { loaded: false, loadPromise: null };
const anamnesisQuestionObservers = new WeakMap();
let anamnesisQuestionPopoverEl = null;
let anamnesisQuestionActiveButton = null;
let anamnesisQuestionActiveAnchor = null;
let anamnesisQuestionHoverTimer = null;
const ANAMNESIS_QUESTION_POPOVER_ID = "anamnesis-question-popover";

function normalizeAnamnesisQuestionKey(value){
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function parseAnamnesisPromptList(value){
  return String(value || "")
    .split("||")
    .map(item => normalizeAnamnesisText(item))
    .filter(Boolean);
}

function pairAnamnesisPromptLists(enItems = [], skItems = []){
  const length = Math.max(enItems.length, skItems.length);
  const pairs = [];
  for(let i = 0; i < length; i++){
    const en = String(enItems[i] || "").trim();
    const sk = String(skItems[i] || "").trim();
    if(!en && !sk) continue;
    pairs.push({ en: en || sk, sk: sk || en });
  }
  return pairs;
}

async function loadAnamnesisQuestionPrompts(){
  anamnesisQuestionPromptMap.clear();
  let parsed = null;
  let lastErr = null;
  for(const path of ANAMNESIS_QUESTION_PROMPT_CANDIDATES){
    try{
      const txt = await loadFile(path);
      if(!String(txt || "").trim()) continue;
      const rows = parseCSVLines(txt);
      if(rows.length < 2) continue;
      parsed = rows;
      break;
    }catch(e){
      lastErr = e;
    }
  }
  if(!parsed){
    if(lastErr) console.warn("Anamnesis question prompts load failed:", lastErr.message || lastErr);
    return false;
  }
  for(const row of rowsToObjects(parsed)){
    const key = normalizeAnamnesisQuestionKey(row.key);
    if(!key) continue;
    anamnesisQuestionPromptMap.set(key, {
      key,
      en: normalizeAnamnesisText(row.english_question),
      sk: normalizeAnamnesisText(row.slovak_question),
      kind: String(row.kind || "patient").trim().toLowerCase() === "clinical" ? "clinical" : "patient",
      followupsEn: parseAnamnesisPromptList(row.english_followups),
      followupsSk: parseAnamnesisPromptList(row.slovak_followups),
      positiveEn: parseAnamnesisPromptList(row.english_if_positive),
      positiveSk: parseAnamnesisPromptList(row.slovak_if_positive),
      guidanceEn: parseAnamnesisPromptList(row.english_guidance),
      guidanceSk: parseAnamnesisPromptList(row.slovak_guidance)
    });
  }
  return anamnesisQuestionPromptMap.size > 0;
}

async function ensureAnamnesisQuestionPromptsLoaded(){
  if(anamnesisQuestionPromptState.loaded) return true;
  if(anamnesisQuestionPromptState.loadPromise) return anamnesisQuestionPromptState.loadPromise;
  anamnesisQuestionPromptState.loadPromise = (async ()=>{
    try{
      anamnesisQuestionPromptState.loaded = await loadAnamnesisQuestionPrompts();
      return anamnesisQuestionPromptState.loaded;
    }catch(e){
      console.warn("Anamnesis question prompt initialization failed:", e.message || e);
      return false;
    }finally{
      anamnesisQuestionPromptState.loadPromise = null;
    }
  })();
  return anamnesisQuestionPromptState.loadPromise;
}

function getAnamnesisDictionaryRowByAnyText(value){
  const normalized = normalizeAnamnesisText(value);
  if(!normalized) return null;
  const direct = anamnesisDictionary.get(normalized);
  if(direct) return direct;
  const lower = normalized.toLowerCase();
  for(const row of anamnesisDictionaryById.values()){
    if([row.english, row.slovak, row.german].some(item => normalizeAnamnesisText(item).toLowerCase() === lower)){
      return row;
    }
  }
  return null;
}

function humanizeAnamnesisQuestionFieldName(value){
  return String(value || "")
    .replace(/^(ped_|psych_|anam_)/i, "")
    .replace(/^(spg_|spl_|vital_|ref_|hpi_|ros_|pmh_)/i, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, char => char.toUpperCase())
    .trim();
}

function cleanAnamnesisQuestionLabelText(value){
  return normalizeAnamnesisText(String(value || "")
    .replace(/[?]\s*$/g, "")
    .replace(/\s+[+−-]\s*$/g, ""));
}

function getAnamnesisQuestionLabelPair(target, explicitLabel = ""){
  const keyed = target && target.closest ? target.closest("[data-anam-key]") : null;
  const dataKey = String((target && target.dataset && target.dataset.anamKey) || (keyed && keyed.dataset && keyed.dataset.anamKey) || "").trim();
  if(dataKey){
    const row = anamnesisDictionaryById.get(dataKey);
    if(row && (row.english || row.slovak)){
      return {
        en: cleanAnamnesisQuestionLabelText(row.english || row.slovak),
        sk: cleanAnamnesisQuestionLabelText(row.slovak || row.english)
      };
    }
  }
  let raw = explicitLabel;
  if(!raw && target){
    if(target.classList && target.classList.contains("anam-psych-field-label")) raw = target.textContent;
    if(!raw && target.closest){
      const psychLabel = target.closest(".anam-psych-field")?.querySelector(".anam-psych-field-label .anam-help-term-text");
      if(psychLabel) raw = psychLabel.textContent;
    }
    if(!raw && target.matches && target.matches("input,textarea,select")) raw = target.getAttribute("placeholder") || "";
    if(!raw && target.tagName === "TD") raw = target.textContent;
    if(!raw && target.matches && target.matches("span,strong,label")) raw = target.textContent;
  }
  raw = cleanAnamnesisQuestionLabelText(raw);
  const dictionaryRow = getAnamnesisDictionaryRowByAnyText(raw);
  if(dictionaryRow){
    return {
      en: cleanAnamnesisQuestionLabelText(dictionaryRow.english || raw),
      sk: cleanAnamnesisQuestionLabelText(dictionaryRow.slovak || dictionaryRow.english || raw)
    };
  }
  const fallback = raw || humanizeAnamnesisQuestionFieldName(target && target.name);
  return { en: fallback, sk: fallback };
}

function isGenericAnamnesisOptionLabel(text){
  return /^(yes|no|male|female|áno|nie|muž|žena)$/i.test(cleanAnamnesisQuestionLabelText(text));
}

function isClinicalAnamnesisQuestionTarget(target){
  if(!target) return false;
  const name = String(target.name || "").toLowerCase();
  if(/^(spg_|spl_|vital_|ref_|ped_spg_|ped_spl_|ped_vital_|ped_spine_)/.test(name)) return true;
  if(target.classList && target.classList.contains("anam-psych-clinician")) return true;
  if(target.closest && target.closest(".anam-psych-clinician")) return true;
  const section = target.closest ? target.closest(".anam-section") : null;
  const heading = section ? cleanAnamnesisQuestionLabelText(section.querySelector("summary strong, h3")?.textContent || "").toLowerCase() : "";
  return /status praesens|vital signs|physical|neurological|mental state examination|reference values|clinical formulation/.test(heading);
}

function getExplicitAnamnesisQuestionPrompt(target, explicitLabel = ""){
  const keys = [];
  const add = value => {
    const key = normalizeAnamnesisQuestionKey(value);
    if(!key) return;
    keys.push(key);
    const canonical = key.replace(/^ob_(preg|fetus|baby|visit|test|med|allergy|procedure)_\d+_/, "ob_$1_").replace(/_\d+$/, "");
    if(canonical !== key) keys.push(canonical);
    const structured = canonical.replace(/^(ped|psych|ob)_struct_/, "$1_");
    if(structured !== canonical) keys.push(structured);
  };
  add(target?.name);
  add(target?.dataset?.anamQuestionKey);
  add(target?.dataset?.anamKey);
  add(target?.closest?.("[data-anam-key]")?.dataset?.anamKey);
  const obField = target?.closest?.("[data-ob-field]");
  if(obField) {
    add(obField.querySelector("input[name],textarea[name],select[name]")?.name);
    add("ob_" + obField.dataset.obField);
  }
  const field = target?.closest?.(".anam-psych-field, .anam-row, tbody tr");
  if(field) {
    const controls = [...field.querySelectorAll("input[name],textarea[name],select[name]")];
    if(controls.length === 1) add(controls[0].name);
  }
  const pair = getAnamnesisQuestionLabelPair(target, explicitLabel);
  if(pair.en) add("label:" + pair.en);
  if(pair.sk) add("label:" + pair.sk);
  for(const key of keys){
    const prompt = anamnesisQuestionPromptMap.get(key);
    if(prompt) return prompt;
  }
  return null;
}

function getGenericAnamnesisFollowups(target, clinical = false){
  if(clinical){
    return {
      en: ["Document the relevant positive and negative findings.", "Compare with the expected normal finding and note severity or asymmetry where relevant."],
      sk: ["Zaznamenajte relevantné pozitívne aj negatívne nálezy.", "Porovnajte s očakávaným normálnym nálezom a podľa potreby uveďte závažnosť alebo asymetriu."]
    };
  }
  const name = String(target && target.name || "").toLowerCase();
  if(!name) return { en: [], sk: [] };
  if(/^(ros_|ped_ros_|hpi_|ped_hpi_)/.test(name)){
    return {
      en: ["When did it start?", "How often does it happen and how long does it last?", "How severe is it?", "What makes it better or worse?", "Has it changed over time?"],
      sk: ["Kedy sa to začalo?", "Ako často sa to objavuje a ako dlho to trvá?", "Aká je závažnosť?", "Čo to zlepšuje alebo zhoršuje?", "Zmenilo sa to v priebehu času?"]
    };
  }
  if(/^(pmh_|ped_pmh_|ped_family_|family_)/.test(name)){
    return {
      en: ["When was it diagnosed or first noticed?", "How is it currently treated or followed?", "Is it well controlled?", "Has it caused complications or hospital admissions?"],
      sk: ["Kedy bolo ochorenie diagnostikované alebo prvýkrát zistené?", "Ako sa v súčasnosti lieči alebo sleduje?", "Je dobre kontrolované?", "Spôsobilo komplikácie alebo hospitalizácie?"]
    };
  }
  if(/^(med_|ped_med_|allerg|blood_transfusion)/.test(name)){
    return {
      en: ["What exactly was taken or given?", "What dose or amount and how often?", "When was the last dose or exposure?", "Were there any adverse effects or reactions?"],
      sk: ["Čo presne pacient užil alebo dostal?", "V akej dávke alebo množstve a ako často?", "Kedy bola posledná dávka alebo expozícia?", "Vyskytli sa nežiaduce účinky alebo reakcie?"]
    };
  }
  if(/^(social_|epi_|abuse_|ped_social_|ped_substance_|ped_headsss_)/.test(name)){
    return {
      en: ["Can you tell me more about that?", "How often or to what extent?", "Has it affected health, daily functioning, school, work or relationships?"],
      sk: ["Môžete mi o tom povedať viac?", "Ako často alebo v akej miere?", "Ovplyvnilo to zdravie, každodenné fungovanie, školu, prácu alebo vzťahy?"]
    };
  }
  if(/^(gyn_|sexual_)/.test(name)){
    return {
      en: ["When did this last occur or change?", "Is there pain, bleeding or another associated symptom?", "Is pregnancy possible or relevant to the current problem?"],
      sk: ["Kedy sa to naposledy vyskytlo alebo zmenilo?", "Je prítomná bolesť, krvácanie alebo iný pridružený príznak?", "Je možné tehotenstvo alebo je relevantné k aktuálnemu problému?"]
    };
  }
  if(/^ped_/.test(name)){
    return {
      en: ["When was this first noticed?", "Is it different from the child's usual baseline?", "How does it affect feeding, sleep, play, school or development?"],
      sk: ["Kedy ste si to prvýkrát všimli?", "Je to odlišné od bežného stavu dieťaťa?", "Ako to ovplyvňuje kŕmenie, spánok, hru, školu alebo vývin?"]
    };
  }
  return { en: [], sk: [] };
}

function buildFallbackAnamnesisQuestionPrompt(target, explicitLabel = ""){
  const pair = getAnamnesisQuestionLabelPair(target, explicitLabel);
  if(!pair.en && !pair.sk) return null;
  const clinical = isClinicalAnamnesisQuestionTarget(target);
  const enLabel = pair.en || pair.sk;
  const skLabel = pair.sk || pair.en;
  const generic = getGenericAnamnesisFollowups(target, clinical);
  if(clinical){
    return {
      en: "Assess: " + enLabel + ".",
      sk: "Zhodnoťte: " + skLabel + ".",
      kind: "clinical",
      followupsEn: generic.en,
      followupsSk: generic.sk,
      positiveEn: [],
      positiveSk: []
    };
  }
  const prompt = /[?]$/.test(String(explicitLabel || "").trim())
    ? String(explicitLabel || "").trim()
    : "Ask about: " + enLabel + ".";
  return {
    en: prompt,
    sk: "Spýtajte sa na: " + skLabel + ".",
    kind: "patient",
    followupsEn: generic.en,
    followupsSk: generic.sk,
    positiveEn: [],
    positiveSk: []
  };
}

function resolveAnamnesisQuestionPrompt(target, explicitLabel = ""){
  return getExplicitAnamnesisQuestionPrompt(target, explicitLabel);
}

function ensureAnamnesisQuestionPopover(){
  if(anamnesisQuestionPopoverEl && document.body.contains(anamnesisQuestionPopoverEl)) return anamnesisQuestionPopoverEl;
  const pop = document.createElement("div");
  pop.id = ANAMNESIS_QUESTION_POPOVER_ID;
  pop.className = "anam-question-popover hidden";
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-hidden", "true");
  pop.setAttribute("aria-label", "Suggested anamnesis question");
  pop.addEventListener("mouseenter", ()=>{
    if(anamnesisQuestionHoverTimer){
      clearTimeout(anamnesisQuestionHoverTimer);
      anamnesisQuestionHoverTimer = null;
    }
  });
  pop.addEventListener("mouseleave", ()=>{
    if(window.matchMedia && window.matchMedia("(hover: hover)").matches) scheduleAnamnesisQuestionPopoverClose();
  });
  document.body.appendChild(pop);
  anamnesisQuestionPopoverEl = pop;
  return pop;
}

function closeAnamnesisQuestionPopover(){
  if(anamnesisQuestionHoverTimer){
    clearTimeout(anamnesisQuestionHoverTimer);
    anamnesisQuestionHoverTimer = null;
  }
  if(anamnesisQuestionActiveButton) anamnesisQuestionActiveButton.setAttribute("aria-expanded", "false");
  if(anamnesisQuestionPopoverEl){
    anamnesisQuestionPopoverEl.classList.add("hidden");
    anamnesisQuestionPopoverEl.setAttribute("aria-hidden", "true");
  }
  anamnesisQuestionActiveButton = null;
  anamnesisQuestionActiveAnchor = null;
}

function scheduleAnamnesisQuestionPopoverClose(){
  if(anamnesisQuestionHoverTimer) clearTimeout(anamnesisQuestionHoverTimer);
  anamnesisQuestionHoverTimer = setTimeout(()=> closeAnamnesisQuestionPopover(), 180);
}

function positionAnamnesisQuestionPopover(anchor){
  if(!anamnesisQuestionPopoverEl || !anchor) return;
  const margin = 10;
  const gap = 8;
  anamnesisQuestionPopoverEl.style.visibility = "hidden";
  anamnesisQuestionPopoverEl.classList.remove("hidden");
  anamnesisQuestionPopoverEl.setAttribute("aria-hidden", "false");
  const anchorRect = anchor.getBoundingClientRect();
  const popRect = anamnesisQuestionPopoverEl.getBoundingClientRect();
  let left = anchorRect.left + anchorRect.width / 2 - popRect.width / 2;
  left = Math.max(margin, Math.min(left, Math.max(margin, window.innerWidth - popRect.width - margin)));
  let top = anchorRect.bottom + gap;
  let placement = "bottom";
  if(top + popRect.height > window.innerHeight - margin && anchorRect.top - popRect.height - gap >= margin){
    top = anchorRect.top - popRect.height - gap;
    placement = "top";
  }
  anamnesisQuestionPopoverEl.style.left = Math.round(left) + "px";
  anamnesisQuestionPopoverEl.style.top = Math.round(Math.max(margin, top)) + "px";
  anamnesisQuestionPopoverEl.dataset.placement = placement;
  anamnesisQuestionPopoverEl.style.visibility = "visible";
}

function openAnamnesisQuestionPopover(button, anchor, prompt){
  if(!prompt || (!prompt.en && !prompt.sk)) return;
  const pop = ensureAnamnesisQuestionPopover();
  pop.innerHTML = "";
  const head = document.createElement("div");
  head.className = "anam-question-popover-head";
  const title = document.createElement("strong");
  title.textContent = prompt.kind === "clinical" ? "Assessment prompt" : "Suggested question";
  const close = document.createElement("button");
  close.type = "button";
  close.className = "anam-question-popover-close";
  close.setAttribute("aria-label", "Close question help");
  close.textContent = "×";
  close.addEventListener("click", (event)=>{
    event.preventDefault();
    closeAnamnesisQuestionPopover();
    button.focus();
  });
  head.append(title, close);
  pop.appendChild(head);

  const makeLine = (code, language, value)=>{
    const row = document.createElement("div");
    row.className = "anam-question-language-row";
    const badge = document.createElement("span");
    badge.className = "anam-question-language-badge";
    badge.textContent = code;
    const body = document.createElement("div");
    const label = document.createElement("small");
    label.textContent = language;
    const question = document.createElement("p");
    question.textContent = value || "—";
    body.append(label, question);
    row.append(badge, body);
    return row;
  };
  pop.appendChild(makeLine("EN", "English", prompt.en || prompt.sk));
  pop.appendChild(makeLine("SK", "Slovenčina", prompt.sk || prompt.en));

  const appendQuestionBranch = (titleText, enItems, skItems, tone = "followup")=>{
    const pairs = pairAnamnesisPromptLists(enItems, skItems);
    if(pairs.length === 0) return;
    const details = document.createElement("details");
    details.className = `anam-question-branch anam-question-branch-${tone}`;
    const summary = document.createElement("summary");
    const title = document.createElement("span");
    title.textContent = titleText;
    const count = document.createElement("span");
    count.className = "anam-question-branch-count";
    count.textContent = String(pairs.length);
    summary.append(title, count);
    details.appendChild(summary);
    const list = document.createElement("ol");
    list.className = "anam-question-followup-list";
    for(const pair of pairs){
      const item = document.createElement("li");
      const en = document.createElement("div");
      en.className = "anam-question-followup-line";
      const enBadge = document.createElement("span");
      enBadge.className = "anam-question-mini-badge";
      enBadge.textContent = "EN";
      const enText = document.createElement("span");
      enText.textContent = pair.en;
      en.append(enBadge, enText);
      const sk = document.createElement("div");
      sk.className = "anam-question-followup-line";
      const skBadge = document.createElement("span");
      skBadge.className = "anam-question-mini-badge";
      skBadge.textContent = "SK";
      const skText = document.createElement("span");
      skText.textContent = pair.sk;
      sk.append(skBadge, skText);
      item.append(en, sk);
      list.appendChild(item);
    }
    details.appendChild(list);
    pop.appendChild(details);
  };

  appendQuestionBranch("Follow-up questions", prompt.followupsEn || [], prompt.followupsSk || [], "followup");
  appendQuestionBranch(prompt.kind === "clinical" ? "If abnormal" : "If positive / relevant", prompt.positiveEn || [], prompt.positiveSk || [], "positive");
  appendQuestionBranch("Student guidance / Poznámky pre študenta", prompt.guidanceEn || [], prompt.guidanceSk || [], "guidance");

  if(anamnesisQuestionActiveButton && anamnesisQuestionActiveButton !== button){
    anamnesisQuestionActiveButton.setAttribute("aria-expanded", "false");
  }
  anamnesisQuestionActiveButton = button;
  anamnesisQuestionActiveAnchor = anchor;
  button.setAttribute("aria-expanded", "true");
  button.setAttribute("aria-controls", ANAMNESIS_QUESTION_POPOVER_ID);
  positionAnamnesisQuestionPopover(anchor);
}

function toggleAnamnesisQuestionPopover(button, anchor, prompt){
  const isOpen = anamnesisQuestionActiveButton === button && anamnesisQuestionPopoverEl && !anamnesisQuestionPopoverEl.classList.contains("hidden");
  if(isOpen) closeAnamnesisQuestionPopover();
  else openAnamnesisQuestionPopover(button, anchor, prompt);
}

function isAnamnesisQuestionHelpRelevant(target, explicitLabel = ""){
  if(!target) return false;
  if(target.classList?.contains('anam-ob-label') && target.closest('.anam-ob-brief, .anam-ob-notes')) return false;
  const name = String(target.name || "").trim().toLowerCase();
  const placeholder = cleanAnamnesisQuestionLabelText(target.getAttribute && target.getAttribute("placeholder") || "").toLowerCase();
  const labelText = cleanAnamnesisQuestionLabelText(explicitLabel || target.textContent || "").toLowerCase();

  if(target.classList && target.classList.contains("anam-group-title")) return false;
  if(name === "anamnesis_global_notes" || /(?:^|_)(?:notes?|comments?|summary|other_notes?)$/.test(name)) return false;
  if(/(?:other\s*\/\s*notes|general notes|write your .*notes|optional response notes|additional notes|free notes)/i.test(placeholder)) return false;
  if(/^(?:general|head & neck|cardiovascular|respiratory|gastrointestinal|genitourinary|neurological|musculoskeletal|endocrine|skin|haematological|hematological)$/i.test(labelText)) return false;

  if(target.matches && target.matches("strong") && target.closest){
    const row = target.closest(".anam-row");
    if(row && row.querySelectorAll('label input[type="checkbox"], label input[type="radio"]').length >= 2) return false;
  }
  return true;
}

function createAnamnesisQuestionHelpButton(target, explicitLabel = ""){
  if(!isAnamnesisQuestionHelpRelevant(target, explicitLabel)) return null;
  const prompt = getExplicitAnamnesisQuestionPrompt(target, explicitLabel);
  if(!prompt) return null;
  const labelPair = getAnamnesisQuestionLabelPair(target, explicitLabel);
  const button = document.createElement("button");
  button.type = "button";
  button.className = "anam-question-help-button";
  button.textContent = "?";
  button.__anamQuestionPrompt = prompt;
  button.__anamQuestionLabel = labelPair;
  button.dataset.anamQuestionKey = String(prompt.key || target && target.dataset && target.dataset.anamQuestionKey || target && target.name || target && target.dataset && target.dataset.anamKey || labelPair.en || labelPair.sk || "");
  button.setAttribute("aria-label", prompt.kind === "clinical"
    ? "Show assessment prompt in English and Slovak"
    : "Show suggested question in English and Slovak");
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-controls", ANAMNESIS_QUESTION_POPOVER_ID);
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (event)=>{
    event.preventDefault();
    event.stopPropagation();
    toggleAnamnesisQuestionPopover(button, button.closest(".anam-question-anchor") || button, prompt);
  });
  button.addEventListener("mouseenter", ()=>{
    if(window.matchMedia && window.matchMedia("(hover: hover)").matches){
      if(anamnesisQuestionHoverTimer) clearTimeout(anamnesisQuestionHoverTimer);
      openAnamnesisQuestionPopover(button, button.closest(".anam-question-anchor") || button, prompt);
    }
  });
  button.addEventListener("mouseleave", ()=>{
    if(window.matchMedia && window.matchMedia("(hover: hover)").matches) scheduleAnamnesisQuestionPopoverClose();
  });
  button.addEventListener("focus", ()=>{
    if(window.matchMedia && window.matchMedia("(hover: hover)").matches){
      openAnamnesisQuestionPopover(button, button.closest(".anam-question-anchor") || button, prompt);
    }
  });
  return button;
}

function decorateAnamnesisQuestionControl(control){
  if(!control) return;
  if(control.dataset.anamQuestionReady === "1"){
    const wrapper = control.closest(".anam-question-control-wrap");
    const label = (control.type === "checkbox" || control.type === "radio") ? control.closest("label") : null;
    const liveButton = (wrapper && wrapper.querySelector(":scope > .anam-question-help-button")) || (label && label.querySelector(":scope > .anam-question-help-button"));
    if(liveButton) return;
    delete control.dataset.anamQuestionReady;
    if(label) delete label.dataset.anamQuestionReady;
  }
  if(control.type === "hidden" || control.classList.contains("anam-ob-canonical") || control.closest(".anam-question-popover")) return;
  const obRow=control.closest('.anam-ob-field');
  if(obRow && !obRow.classList.contains('anam-ob-brief') && obRow.querySelector(':scope > .anam-ob-label .anam-question-help-button, :scope > span .anam-question-help-button')) return;
  if(control.closest(".anam-repeater-head")) return;

  const psychField = control.closest(".anam-psych-field");
  if(psychField && psychField.querySelector(".anam-psych-field-label[data-anam-question-ready=\"1\"]")){
    control.dataset.anamQuestionReady = "1";
    return;
  }
  const row = control.closest(".anam-row");
  if(row && row.querySelector(":scope > span:first-child[data-anam-question-ready=\"1\"], :scope > strong:first-child[data-anam-question-ready=\"1\"]")){
    if(control.type !== "checkbox" && control.type !== "radio"){
      control.dataset.anamQuestionReady = "1";
      return;
    }
  }
  const tableRow = control.closest("tbody tr");
  if(tableRow){
    const rowLabel = tableRow.querySelector(":scope > td:first-child[data-anam-question-ready=\"1\"]");
    if(rowLabel){
      control.dataset.anamQuestionReady = "1";
      return;
    }
  }
  const placeholder = cleanAnamnesisQuestionLabelText(control.getAttribute("placeholder") || "");
  const controlName = String(control.name || "").trim().toLowerCase();
  if(/^(notes?|other|details|reason|if yes details|add notes|enter value|optional response notes)$/i.test(placeholder)
      || /(?:other\s*\/\s*notes|general notes|write your .*notes|additional notes|free notes)/i.test(placeholder)
      || controlName === "anamnesis_global_notes"
      || /(?:^|_)(?:notes?|comments?|summary|other_notes?)$/.test(controlName)){
    control.dataset.anamQuestionReady = "1";
    return;
  }

  if(control.type === "checkbox" || control.type === "radio"){
    const label = control.closest("label");
    if(!label || label.dataset.anamQuestionReady === "1") return;
    const labelText = cleanAnamnesisQuestionLabelText(label.textContent);
    if(!labelText || isGenericAnamnesisOptionLabel(labelText)) return;
    const button = createAnamnesisQuestionHelpButton(control, labelText);
    if(!button) return;
    label.classList.add("anam-question-anchor", "anam-question-inline-label");
    label.appendChild(button);
    label.dataset.anamQuestionReady = "1";
    control.dataset.anamQuestionReady = "1";
    return;
  }
  if(control.closest(".anam-question-control-wrap")){
    control.dataset.anamQuestionReady = "1";
    return;
  }
  const button = createAnamnesisQuestionHelpButton(control);
  if(!button) return;
  const parent = control.parentNode;
  if(!parent) return;
  const wrap = document.createElement("div");
  wrap.className = "anam-question-control-wrap anam-question-anchor";
  parent.insertBefore(wrap, control);
  wrap.appendChild(control);
  wrap.appendChild(button);
  control.dataset.anamQuestionReady = "1";
}

function decorateAnamnesisQuestionLabel(label){
  if(!label) return;
  if(label.dataset.anamQuestionReady === "1"){
    if(label.querySelector(":scope > .anam-question-help-button")) return;
    delete label.dataset.anamQuestionReady;
  }
  const labelText = cleanAnamnesisQuestionLabelText(label.textContent);
  if(!labelText || isGenericAnamnesisOptionLabel(labelText)) return;
  const button = createAnamnesisQuestionHelpButton(label, labelText);
  if(!button) return;
  label.classList.add("anam-question-anchor", "anam-question-labelled-point");
  label.appendChild(button);
  label.dataset.anamQuestionReady = "1";
}

function decorateAnamnesisTableRows(root){
  root.querySelectorAll("tbody tr").forEach(row=>{
    const first = row.querySelector(":scope > td:first-child");
    if(!first || first.dataset.anamQuestionReady === "1" || first.querySelector("input,textarea,select")) return;
    decorateAnamnesisQuestionLabel(first);
  });
}

function decorateAnamnesisGroupLabels(root){
  root.querySelectorAll(".anam-row > span:first-child, .anam-row > strong:first-child, .anam-psych-field-label, .anam-question-label").forEach(label=>{
    decorateAnamnesisQuestionLabel(label);
  });
}

function decorateAnamnesisQuestionHelp(root){
  if(!root) return;
  root.querySelectorAll(".anam-question-help-button").forEach(button=>{
    const anchor = button.closest(".anam-question-anchor");
    const control = anchor && anchor.querySelector ? anchor.querySelector("input,textarea,select") : null;
    const labelTarget = !control && anchor ? anchor : null;
    const explicitLabel = button.__anamQuestionLabel && (button.__anamQuestionLabel.en || button.__anamQuestionLabel.sk) || "";
    const prompt = control ? getExplicitAnamnesisQuestionPrompt(control, explicitLabel) : (labelTarget ? getExplicitAnamnesisQuestionPrompt(labelTarget, explicitLabel) : null);
    const relevant = control ? isAnamnesisQuestionHelpRelevant(control, explicitLabel) : (labelTarget ? isAnamnesisQuestionHelpRelevant(labelTarget, explicitLabel) : false);
    if(!prompt || !relevant){
      if(anamnesisQuestionActiveButton === button) closeAnamnesisQuestionPopover();
      button.remove();
      if(control) delete control.dataset.anamQuestionReady;
      if(labelTarget) delete labelTarget.dataset.anamQuestionReady;
    }
  });
  root.querySelectorAll('[data-anam-question-ready="1"]').forEach(el=>{
    const isControl = el.matches && el.matches("input,textarea,select");
    const wrapper = isControl ? el.closest(".anam-question-control-wrap") : null;
    const label = isControl && (el.type === "checkbox" || el.type === "radio") ? el.closest("label") : null;
    const hasButton = isControl
      ? !!((wrapper && wrapper.querySelector(":scope > .anam-question-help-button")) || (label && label.querySelector(":scope > .anam-question-help-button")))
      : !!el.querySelector(":scope > .anam-question-help-button");
    if(!hasButton) delete el.dataset.anamQuestionReady;
  });
  decorateAnamnesisGroupLabels(root);
  decorateAnamnesisTableRows(root);
  root.querySelectorAll("input, textarea, select").forEach(control=> decorateAnamnesisQuestionControl(control));
}

function getAnamnesisQuestionGuideSectionLabel(button){
  const section = button && button.closest ? button.closest(".anam-section") : null;
  if(!section) return "Other";
  const heading = section.querySelector(":scope > summary strong, :scope > summary, :scope > h3");
  return cleanAnamnesisQuestionLabelText(heading ? heading.textContent : "") || "Other";
}

function ensureAnamnesisQuestionGuideModal(){
  let overlay = document.getElementById("anamnesis-question-guide-overlay");
  if(overlay) return overlay;
  overlay = document.createElement("div");
  overlay.id = "anamnesis-question-guide-overlay";
  overlay.className = "modal-overlay anam-question-guide-overlay hidden";
  overlay.setAttribute("aria-hidden", "true");
  overlay.innerHTML = `
    <div class="modal anam-question-guide-modal" role="dialog" aria-modal="true" aria-labelledby="anamnesis-question-guide-title">
      <div class="anam-question-guide-head">
        <div>
          <h3 id="anamnesis-question-guide-title">Questions EN/SK</h3>
          <p class="muted small">Complete question guide for the currently selected anamnesis workflow.</p>
        </div>
        <button type="button" class="anam-question-guide-close" aria-label="Close question guide">×</button>
      </div>
      <input type="search" class="anam-question-guide-search" placeholder="Search questions / Hľadať otázky" aria-label="Search anamnesis questions">
      <div class="anam-question-guide-status small"></div>
      <div class="anam-question-guide-list"></div>
    </div>`;
  document.body.appendChild(overlay);
  const close = ()=>{
    overlay.classList.add("hidden");
    overlay.setAttribute("aria-hidden", "true");
  };
  overlay.querySelector(".anam-question-guide-close")?.addEventListener("click", close);
  overlay.addEventListener("click", event=>{ if(event.target === overlay) close(); });
  overlay.querySelector(".anam-question-guide-search")?.addEventListener("input", ()=> renderAnamnesisQuestionGuide());
  return overlay;
}

function buildAnamnesisGuidePromptRows(form){
  const seen = new Set();
  const rows = [];
  form.querySelectorAll(".anam-question-help-button").forEach(button=>{
    const prompt = button.__anamQuestionPrompt;
    if(!prompt) return;
    const label = button.__anamQuestionLabel || { en: "", sk: "" };
    const key = normalizeAnamnesisQuestionKey(button.dataset.anamQuestionKey || label.en || label.sk || prompt.en || prompt.sk);
    if(!key || seen.has(key)) return;
    seen.add(key);
    rows.push({ key, label, prompt, section: getAnamnesisQuestionGuideSectionLabel(button) });
  });
  return rows;
}

function renderAnamnesisQuestionGuide(){
  const overlay = ensureAnamnesisQuestionGuideModal();
  const form = getActiveAnamnesisForm();
  const list = overlay.querySelector(".anam-question-guide-list");
  const status = overlay.querySelector(".anam-question-guide-status");
  const search = normalizeAnamnesisQuestionKey(overlay.querySelector(".anam-question-guide-search")?.value || "");
  if(!form || !list) return;
  decorateAnamnesisQuestionHelp(form);
  let rows = buildAnamnesisGuidePromptRows(form);
  if(search){
    rows = rows.filter(row=>{
      const prompt = row.prompt;
      return normalizeAnamnesisQuestionKey([
        row.section, row.label.en, row.label.sk, prompt.en, prompt.sk,
        ...(prompt.followupsEn || []), ...(prompt.followupsSk || []),
        ...(prompt.positiveEn || []), ...(prompt.positiveSk || [])
      ].join(" ")).includes(search);
    });
  }
  list.innerHTML = "";
  if(status) status.textContent = `${rows.length} question${rows.length === 1 ? "" : "s"}`;
  if(rows.length === 0){
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "No matching questions found.";
    list.appendChild(empty);
    return;
  }
  let lastSection = "";
  for(const row of rows){
    if(row.section !== lastSection){
      lastSection = row.section;
      const section = document.createElement("h4");
      section.className = "anam-question-guide-section";
      section.textContent = row.section;
      list.appendChild(section);
    }
    const details = document.createElement("details");
    details.className = "anam-question-guide-item";
    const summary = document.createElement("summary");
    summary.textContent = row.prompt.en || row.prompt.sk || "Question";
    details.appendChild(summary);
    const body = document.createElement("div");
    body.className = "anam-question-guide-item-body";
    const addLang = (code, text)=>{
      const line = document.createElement("div");
      line.className = "anam-question-guide-primary";
      const badge = document.createElement("span"); badge.className = "anam-question-mini-badge"; badge.textContent = code;
      const value = document.createElement("span"); value.textContent = text || "—";
      line.append(badge, value); body.appendChild(line);
    };
    addLang("EN", row.prompt.en || row.prompt.sk);
    addLang("SK", row.prompt.sk || row.prompt.en);
    const addBranch = (title, enItems, skItems)=>{
      const pairs = pairAnamnesisPromptLists(enItems, skItems);
      if(!pairs.length) return;
      const titleEl = document.createElement("strong");
      titleEl.className = "anam-question-guide-branch-title";
      titleEl.textContent = title;
      body.appendChild(titleEl);
      const ol = document.createElement("ol");
      ol.className = "anam-question-guide-subquestions";
      pairs.forEach(pair=>{
        const li = document.createElement("li");
        const en = document.createElement("div"); en.textContent = `EN: ${pair.en}`;
        const sk = document.createElement("div"); sk.textContent = `SK: ${pair.sk}`;
        li.append(en, sk); ol.appendChild(li);
      });
      body.appendChild(ol);
    };
    addBranch("Follow-up questions", row.prompt.followupsEn || [], row.prompt.followupsSk || []);
    addBranch(row.prompt.kind === "clinical" ? "If abnormal" : "If positive / relevant", row.prompt.positiveEn || [], row.prompt.positiveSk || []);
    addBranch("Student guidance / Poznámky pre študenta", row.prompt.guidanceEn || [], row.prompt.guidanceSk || []);
    details.appendChild(body);
    list.appendChild(details);
  }
}

async function openAnamnesisQuestionGuide(){
  const form = getActiveAnamnesisForm();
  if(!form) return;
  await enhanceAnamnesisQuestionHelp(form);
  const overlay = ensureAnamnesisQuestionGuideModal();
  const search = overlay.querySelector(".anam-question-guide-search");
  if(search) search.value = "";
  renderAnamnesisQuestionGuide();
  overlay.classList.remove("hidden");
  overlay.setAttribute("aria-hidden", "false");
  requestAnimationFrame(()=> search && search.focus());
}

function ensureAnamnesisQuestionGuideButton(){
  let button = document.getElementById("anamnesis-question-guide-open");
  if(button) return button;
  const actions = document.querySelector("#screen-anamnesis .anam-actions");
  if(!actions) return null;
  button = document.createElement("button");
  button.type = "button";
  button.id = "anamnesis-question-guide-open";
  button.className = "secondary anam-question-guide-open";
  button.textContent = "Questions EN/SK";
  button.title = "Open the complete bilingual question and follow-up guide";
  button.addEventListener("click", openAnamnesisQuestionGuide);
  actions.appendChild(button);
  return button;
}

async function enhanceAnamnesisQuestionHelp(form){
  if(!form) return;
  if(anamnesisDictionaryById.size === 0){
    try{ await loadAnamnesisDictionary(); }catch(e){}
  }
  await ensureAnamnesisQuestionPromptsLoaded();
  decorateAnamnesisQuestionHelp(form);
  ensureAnamnesisQuestionGuideButton();
  if(!anamnesisQuestionObservers.has(form) && typeof MutationObserver !== "undefined"){
    let queued = false;
    const observer = new MutationObserver(()=>{
      if(queued) return;
      queued = true;
      requestAnimationFrame(()=>{
        queued = false;
        decorateAnamnesisQuestionHelp(form);
      });
    });
    observer.observe(form, { childList: true, subtree: true });
    anamnesisQuestionObservers.set(form, observer);
  }
}


function normalizeAnamnesisText(text){
  return String(text || '').replace(/\s+/g, ' ').trim();
}

const anamnesisDictionaryState = {
  loaded: false,
  failed: false,
  loadPromise: null
};

async function loadAnamnesisDictionary(){
  try{
    const parsedGroups = [];
    let lastErr = null;
    for(const candidates of ANAMNESIS_DICTIONARY_CANDIDATE_GROUPS){
      let rows = null;
      for(const path of candidates){
        try{
          const txt = await loadFile(path);
          if(!String(txt || '').trim()) continue;
          const parsed = parseCSVLines(txt);
          if(parsed.length < 1) continue;
          const headers = (parsed[0] || []).map(h => String(h || '').replace(/^\uFEFF/, '').trim().toLowerCase());
          const hasId = headers.includes('id_anamnesis') || headers.includes('id');
          const hasEnglish = headers.includes('english_translation');
          if(hasId && hasEnglish){
            rows = parsed;
            break;
          }
        }catch(e){
          lastErr = e;
        }
      }
      if(rows) parsedGroups.push(rows);
    }
    if(parsedGroups.length === 0){
      if(lastErr) throw lastErr;
      throw new Error('Anamnesis files could not be loaded');
    }
    anamnesisDictionary.clear();
    anamnesisDictionaryById.clear();
    for(const rows of parsedGroups){
      const objects = rowsToObjects(rows);
      for(const row of objects){
        const key = String(
          row.id_anamnesis ||
          row.ID_ANAMNESIS ||
          row.id ||
          ''
        ).trim();
        const english = normalizeAnamnesisText(row.english_translation);
        const german = normalizeAnamnesisText(row.german_translation);
        const slovak = normalizeAnamnesisText(row.slovak_translation);
        if(key){
          anamnesisDictionaryById.set(key, { key, english, german, slovak });
        }
        if(!english) continue;
        anamnesisDictionary.set(english, { english, german, slovak });
      }
    }
    if(anamnesisDictionaryById.size === 0){
      throw new Error("Anamnesis dictionaries loaded, but no id_anamnesis keys were parsed");
    }
  }catch(e){
    console.warn('Anamnesis translations load failed:', e.message || e);
    anamnesisDictionary.clear();
    anamnesisDictionaryById.clear();
  }
}

async function ensureAnamnesisDictionaryLoaded(){
  if(anamnesisDictionaryState.loaded) return true;
  if(anamnesisDictionaryState.loadPromise) return anamnesisDictionaryState.loadPromise;
  anamnesisDictionaryState.loadPromise = (async ()=>{
    try{
      await loadAnamnesisDictionary();
      anamnesisDictionaryState.loaded = anamnesisDictionaryById.size > 0 || anamnesisDictionary.size > 0;
      anamnesisDictionaryState.failed = !anamnesisDictionaryState.loaded;
      return anamnesisDictionaryState.loaded;
    }catch(e){
      anamnesisDictionaryState.failed = true;
      return false;
    }finally{
      anamnesisDictionaryState.loadPromise = null;
    }
  })();
  return anamnesisDictionaryState.loadPromise;
}

function translateAnamnesisText(baseText){
  const normalized = normalizeAnamnesisText(baseText);
  if(!normalized) return baseText;
  const row = anamnesisDictionary.get(normalized);
  if(!row) return baseText;
  const lang = normalizeLanguage(state.language);
  if(lang === 'Slovensky' && row.slovak) return row.slovak;
  if(lang === 'Deutsch' && row.german) return row.german;
  if(lang === 'English') return row.english || baseText;
  return row.english || baseText;
}

function translateAnamnesisById(key, fallbackText = ''){
  const row = anamnesisDictionaryById.get(String(key || '').trim());
  if(!row) return fallbackText;
  const lang = normalizeLanguage(state.language);
  if(lang === 'Slovensky' && row.slovak) return row.slovak;
  if(lang === 'Deutsch' && row.german) return row.german;
  if(lang === 'English') return row.english || fallbackText;
  return row.english || fallbackText;
}

function applyAnamnesisTranslationsToDom(){
  const section = document.getElementById('anamnesis-editor-card');
  if(!section || (anamnesisDictionary.size === 0 && anamnesisDictionaryById.size === 0)) return;

  section.querySelectorAll('input[placeholder], textarea[placeholder]').forEach(el=>{
    if(!el.dataset.anamBasePlaceholder){
      el.dataset.anamBasePlaceholder = el.getAttribute('placeholder') || '';
    }
    const base = el.dataset.anamBasePlaceholder;
    const key = String(el.dataset.anamKey || '').trim();
    if(key){
      el.setAttribute('placeholder', translateAnamnesisById(key, base));
      return;
    }
    if(!base) return;
    el.setAttribute('placeholder', translateAnamnesisText(base));
  });

  section.querySelectorAll('[data-anam-title-key]').forEach(el=>{
    const key = String(el.dataset.anamTitleKey || '').trim();
    if(!key) return;
    if(!el.dataset.anamBaseTitle) el.dataset.anamBaseTitle = el.getAttribute('title') || el.getAttribute('aria-label') || '';
    const translated = translateAnamnesisById(key, el.dataset.anamBaseTitle || '');
    if(translated){
      el.setAttribute('title', translated);
      el.setAttribute('aria-label', translated);
    }
  });

  section.querySelectorAll('h2,h3,h4,h5,strong,span,label,summary,th,td,button,option,p,small').forEach(el=>{
    const key = String(el.dataset.anamKey || '').trim();
    if(key){
      const baseText = String(el.dataset.anamBaseText || el.textContent || '');
      if(!el.dataset.anamBaseText) el.dataset.anamBaseText = baseText;
      const translated = translateAnamnesisById(key, baseText);
      if(el.childElementCount > 0){
        let textNode = null;
        for(const n of el.childNodes){
          if(n.nodeType === Node.TEXT_NODE){
            textNode = n;
            break;
          }
        }
        if(!textNode){
          textNode = document.createTextNode("");
          el.appendChild(textNode);
        }
        textNode.nodeValue = " " + translated;
      } else {
        el.textContent = translated;
      }
      return;
    }
    let nodes = anamnesisTextNodes.get(el);
    if(!nodes){
      nodes = [];
      el.childNodes.forEach(node=>{
        if(node.nodeType !== Node.TEXT_NODE) return;
        const template = node.nodeValue || '';
        const base = normalizeAnamnesisText(template);
        if(!base) return;
        nodes.push({ node, template, base });
      });
      anamnesisTextNodes.set(el, nodes);
    }
    for(const item of nodes){
      const translated = translateAnamnesisText(item.base);
      item.node.nodeValue = item.template.replace(item.base, translated);
    }
  });
  renumberInternalAnamnesisSections(document.getElementById("anamnesis-form"));
  applyObstetricLanguage(document.getElementById("anamnesis-obstetric-form"));
}

const TRANSLATION_LANG_CANON = {
  english: "English",
  en: "English",
  deutsch: "Deutsch",
  deutch: "Deutsch",
  german: "Deutsch",
  slovensky: "Slovensky",
  slovak: "Slovensky"
};

function normalizeTranslationHeader(header){
  const raw = String(header || "").trim();
  if(!raw) return raw;
  const key = raw.toLowerCase();
  return TRANSLATION_LANG_CANON[key] || raw;
}

async function loadTranslations(){
  try{
    const txt = await loadFile(withBundledDataCacheVersion(resolveBundledDataUrl('app_language/app_translations.csv')));
    const rows = parseCSVLines(txt);
    if(rows.length < 1) throw new Error('No data in translations file');

    Object.keys(translations).forEach(k => delete translations[k]);

    const headers = rows[0].map(h => repairMojibake(String(h || '').trim()));
    for(let i = 1; i < headers.length; i++) {
      const lang = normalizeTranslationHeader(headers[i]);
      translations[lang] = {};
    }

    for(let i = 1; i < rows.length; i++) {
      const row = rows[i];
      const key = repairMojibake(String(row[0] || '').trim());
      if(!key) continue;

      for(let j = 1; j < headers.length; j++) {
        const lang = normalizeTranslationHeader(headers[j]);
        const text = repairMojibake(String(row[j] || '').trim());
        if(text) translations[lang][key] = text;
      }
    }

    const variations = {
      'english': 'English',
      'en': 'English',
      'deutch': 'Deutsch',
      'deutsch': 'Deutsch',
      'german': 'Deutsch',
      'slovensky': 'Slovensky',
      'slovak': 'Slovensky'
    };
    Object.entries(variations).forEach(([variant, standard]) => {
      if(translations[standard]) translations[variant] = translations[standard];
    });

    for(const [lang, entries] of Object.entries(BUILTIN_TRANSLATION_FALLBACKS)){
      const bucket = translations[lang] && typeof translations[lang] === "object"
        ? translations[lang]
        : (translations[lang] = {});
      for(const [key, value] of Object.entries(entries)){
        if(!bucket[key]) bucket[key] = value;
      }
    }

    Object.entries(variations).forEach(([variant, standard]) => {
      if(translations[standard]) translations[variant] = translations[standard];
    });
  }catch(e){
    console.warn('Translations load failed:', e.message);
  }
}

// --- Medical terms loader ---
const LAB_TAG_FILTER_MODE = "AND"; // switch to "OR" to allow any selected tag
const LAB_SEARCH_DEBOUNCE_MS = 200;
const LAB_VISIBLE_TAGS_ON_CARD = 3;

let medicalTerms = [];
const medicalDataRepository = createMedicalDataRepository({
  loadText: loadBaseFile,
  parseCSVLines,
  rowsToObjectsWithHeaders,
  onLoadError: (...args)=>console.warn(...args)
});

async function ensureMedicalDatasetsLoaded(datasetKeys){
  await medicalDataRepository.ensureMedicalDatasetsLoaded(datasetKeys);
  medicalTerms = medicalDataRepository.getAllTerms();
  return medicalTerms;
}

function isSearchGroupLoaded(groupKey){
  return medicalDataRepository.isSearchGroupLoaded(groupKey);
}

function areAllSearchGroupsLoaded(){
  return medicalDataRepository.areAllSearchGroupsLoaded();
}

async function loadMedicalTerms(options = {}) {
  medicalTerms = await medicalDataRepository.loadMedicalTerms(options);
  return medicalTerms;
}

function normalizeSearchText(value){
  return normalizeSearchLoose(String(value || "").trim().toLowerCase());
}

const pharmacologyService = createPharmacologyService({
  loadText: loadBaseFile,
  onError: (...args)=>console.warn(...args)
});
const pharmacologyState = pharmacologyService.state;
let pharmacologyUi = null;

function searchPharmacology(query){
  return pharmacologyService.searchDrugs(query, {}, { mode: "drug", limit: SEARCH_MAX_RESULTS }).map(result => ({
    kind: "pharmacology",
    row: result.record,
    score: result.score,
    matchedFields: result.matchedFields
  }));
}

async function ensurePharmacologyIndexLoaded(options = {}){
  return pharmacologyService.ensureLoaded(options);
}

function getPharmacologyUi(){
  if(pharmacologyUi) return pharmacologyUi;
  const screen = document.getElementById("screen-pharmacology");
  if(!screen) return null;
  pharmacologyUi = createPharmacologyUi({
    service: pharmacologyService,
    screen
  });
  return pharmacologyUi;
}

async function openPharmacologyScreen(){
  showScreen("screen-pharmacology");
  try{
    await getPharmacologyUi()?.open();
  }catch(error){
    console.warn("Pharmacology module failed to open:", error);
  }
}

// --- Anatomy / muscles loaders ---
let muscleTerms = [];
let anatomyTerms = [];
let anatomyStructureDataset = null;
let anatomyStudyTaxonomyConfig = null;
let anatomyStructureIndex = null;
let anatomyStructureQuestionBank = [];
let anatomyStructureGeneratedQuestionBank = [];
let anatomyStructureOralRubrics = [];
let anatomyStructureClinicalBridges = [];
const ANATOMY_DATASET_SELECT_KEY = "anatomy_dataset_select";
const musclesLoadState = {
  loaded: false,
  failed: false,
  loadPromise: null
};
const anatomyLoadState = {
  loaded: false,
  failed: false,
  loadPromise: null
};
let clinicalCorrelationDataset = null;
let clinicalCorrelations = [];
let clinicalCorrelationSynonyms = {};
let clinicalCorrelationIndex = [];
const clinicalCorrelationSelectedCategories = new Set();
const clinicalCorrelationService = createClinicalCorrelationService({ loadText: loadBaseFile });
const clinicalCorrelationLoadState = {
  loaded: false,
  failed: false,
  loadPromise: null
};

function arrayValue(value){
  return Array.isArray(value) ? value : (value === null || value === undefined || value === '' ? [] : [value]);
}

function flattenAnatomyStructure(record){
  const relationships = getStructureRelations(record?.id, anatomyStructureIndex);
  const relationNames = relationships.map(rel => getStructureTerm(rel.other, 'en') || getStructureTerm(rel.other, 'la') || rel.otherId).filter(Boolean);
  const learning = record?.learning || {};
  return {
    id: String(record?.id || ''),
    type: String(record?.type || ''),
    system: arrayValue(record?.system).join('; '),
    region: arrayValue(record?.region).join('; '),
    english_term: getStructureTerm(record, 'en'),
    latin_term: getStructureTerm(record, 'la'),
    german_term: getStructureTerm(record, 'de'),
    slovak_term: getStructureTerm(record, 'sk'),
    synonyms: getStructureAliases(record).join('; '),
    related_structures: [...new Set(relationNames)].join('; '),
    key_features: arrayValue(record?.key_features).join('; '),
    clinical_notes: arrayValue(record?.clinical_notes).join('; '),
    course_tags: arrayValue(record?.course_tags).join('; '),
    exam_importance: String(learning.exam_importance || ''),
    notes: [...arrayValue(record?.key_features), ...arrayValue(record?.clinical_notes)].join('; '),
    __structure: record
  };
}

async function loadMuscles() {
  try {
    await ensureAnatomyTermsLoaded();
    const structures = Array.isArray(anatomyStructureDataset?.structures) ? anatomyStructureDataset.structures : [];
    muscleTerms = structures
      .filter(record => String(record?.type || '') === 'muscle')
      .flatMap(record => anatomyMuscleToLegacyRows(record));
    if(!muscleTerms.length) throw new Error('No integrated muscle concepts in Anatomy v2.3');
    musclesLoadState.loaded = true;
    musclesLoadState.failed = false;
  } catch(e) {
    console.warn('Integrated muscle load failed:', e.message);
    muscleTerms = [];
    musclesLoadState.loaded = false;
    musclesLoadState.failed = true;
  }
}

async function ensureMusclesLoaded(){
  if(musclesLoadState.loaded) return muscleTerms;
  if(musclesLoadState.loadPromise) return musclesLoadState.loadPromise;
  musclesLoadState.loadPromise = loadMuscles().finally(()=>{
    musclesLoadState.loadPromise = null;
  });
  await musclesLoadState.loadPromise;
  return muscleTerms;
}

async function loadAnatomyTerms() {
  try {
    // The structured v2.3 core is the authoritative Anatomy terminology source.
    // Question banks and teaching extras are optional so a missing auxiliary file
    // can never make the terminology library itself disappear.
    const coreText = await loadBaseFile('anatomy/anatomy_structures_core_elaborated.json');
    anatomyStructureDataset = JSON.parse(coreText);
    anatomyStructureIndex = buildAnatomyStructureIndex(anatomyStructureDataset);

    const optionalSources = await Promise.allSettled([
      loadBaseFile('anatomy/anatomy_structures_question_bank_seed.json'),
      loadBaseFile('anatomy/anatomy_structures_question_bank_generated.json'),
      loadBaseFile('anatomy/anatomy_structures_oral_rubrics_seed.json'),
      loadBaseFile('anatomy/anatomy_structures_clinical_bridges_seed.json'),
      loadBaseFile('anatomy/anatomy_study_taxonomy.json')
    ]);
    const parseOptionalArray = (result, key)=>{
      if(!result || result.status !== 'fulfilled') return [];
      try{
        const parsed = JSON.parse(result.value || '{}');
        return Array.isArray(parsed?.[key]) ? parsed[key] : [];
      }catch(error){
        console.warn(`[anatomy] Optional ${key} source could not be parsed:`, error?.message || error);
        return [];
      }
    };
    anatomyStructureQuestionBank = parseOptionalArray(optionalSources[0], 'questions');
    anatomyStructureGeneratedQuestionBank = parseOptionalArray(optionalSources[1], 'questions');
    anatomyStructureOralRubrics = parseOptionalArray(optionalSources[2], 'rubrics');
    anatomyStructureClinicalBridges = parseOptionalArray(optionalSources[3], 'cases');
    anatomyStudyTaxonomyConfig = null;
    if(optionalSources[4]?.status === 'fulfilled'){
      try{
        const parsedTaxonomy = JSON.parse(optionalSources[4].value || '{}');
        if(Array.isArray(parsedTaxonomy?.regions) && Array.isArray(parsedTaxonomy?.structure_types)){
          anatomyStudyTaxonomyConfig = parsedTaxonomy;
        }
      }catch(error){
        console.warn('[anatomy] Study taxonomy could not be parsed:', error?.message || error);
      }
    }

    const structures = Array.isArray(anatomyStructureDataset?.structures) ? anatomyStructureDataset.structures : [];
    const expectedCount = Number(anatomyStructureDataset?.dataset?.record_count || 0);
    if(expectedCount && structures.length !== expectedCount) throw new Error(`Expected ${expectedCount} anatomy structures, received ${structures.length}`);
    anatomyTerms = structures.map(flattenAnatomyStructure);
    anatomyLoadState.loaded = true;
    anatomyLoadState.failed = false;
  } catch(e) {
    console.warn('Anatomy structures v2 load failed:', e.message);
    anatomyStructureDataset = null;
    anatomyStructureIndex = null;
    anatomyStructureQuestionBank = [];
    anatomyStructureGeneratedQuestionBank = [];
    anatomyStructureOralRubrics = [];
    anatomyStructureClinicalBridges = [];
    anatomyStudyTaxonomyConfig = null;
    anatomyTerms = [];
    anatomyLoadState.loaded = false;
    anatomyLoadState.failed = true;
  }
}

async function ensureAnatomyTermsLoaded(){
  if(anatomyLoadState.loaded) return anatomyTerms;
  if(anatomyLoadState.loadPromise) return anatomyLoadState.loadPromise;
  anatomyLoadState.loadPromise = loadAnatomyTerms().finally(()=>{
    anatomyLoadState.loadPromise = null;
  });
  await anatomyLoadState.loadPromise;
  return anatomyTerms;
}


function normalizeStudyTaxonomyText(value){
  return String(value || '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
}

const DEFAULT_ANATOMY_STUDY_TAXONOMY = {
  regions: [
    { id:'head_neck', label:'Head and neck', aliases:['head and neck'], parts:[
      { label:'Skull and cranial cavity', aliases:['skull','cranial cavity','cranium'] },
      { label:'Scalp and face', aliases:['scalp','face','facial region'] },
      { label:'Orbit', aliases:['orbit','orbital region','eye'] },
      { label:'Ear', aliases:['ear','external ear','middle ear','inner ear'] },
      { label:'Nose and paranasal sinuses', aliases:['nose','nasal cavity','paranasal sinus*'] },
      { label:'Oral cavity', aliases:['oral cavity','mouth'] },
      { label:'Palate', aliases:['palate','hard palate','soft palate'] },
      { label:'Tongue and floor of mouth', aliases:['tongue','floor of mouth'] },
      { label:'Pharynx', aliases:['pharynx','nasopharynx','oropharynx','laryngopharynx'] },
      { label:'Larynx', aliases:['larynx'] },
      { label:'Neck', aliases:['neck','cervical region'] },
      { label:'General head and neck', aliases:['head and neck','head'] }
    ]},
    { id:'back', label:'Back and vertebral column', aliases:['back and vertebral column','back'], parts:[
      { label:'Vertebral column', aliases:['vertebral column','spine','vertebr*'] },
      { label:'Back muscles and fasciae', aliases:['back','deep back','superficial back'] },
      { label:'General back', aliases:['back and vertebral column'] }
    ]},
    { id:'thorax', label:'Thorax', aliases:['thorax','thoracic region'], parts:[
      { label:'Thoracic wall', aliases:['thoracic wall','chest wall','intercostal region'] },
      { label:'Pleura and lungs', aliases:['pleura','lung*','pulmonary region'] },
      { label:'Mediastinum', aliases:['mediastinum','mediastinal region'] },
      { label:'Heart and pericardium', aliases:['heart','cardiac region','pericardium'] },
      { label:'Diaphragm', aliases:['diaphragm'] },
      { label:'General thorax', aliases:['thorax','thoracic region','chest'] }
    ]},
    { id:'abdomen', label:'Abdomen', aliases:['abdomen','abdominal region'], parts:[
      { label:'Anterior abdominal wall', aliases:['anterior abdominal wall','abdominal wall'] },
      { label:'Posterior abdominal wall', aliases:['posterior abdominal wall'] },
      { label:'Peritoneum', aliases:['peritoneum','peritoneal cavity'] },
      { label:'Upper abdominal viscera', aliases:['upper abdomen','foregut','liver','stomach','spleen','pancreas','gallbladder'] },
      { label:'Intestines', aliases:['intestine*','small intestine','large intestine','colon','cecum','appendix'] },
      { label:'Retroperitoneum', aliases:['retroperitoneum','kidney*','adrenal region'] },
      { label:'General abdomen', aliases:['abdomen','abdominal region'] }
    ]},
    { id:'pelvis_perineum', label:'Pelvis and perineum', aliases:['pelvis and perineum','pelvis','pelvic region','perineum'], parts:[
      { label:'Pelvic walls and floor', aliases:['pelvic wall*','pelvic floor'] },
      { label:'Pelvic viscera', aliases:['pelvic viscera','pelvic cavity'] },
      { label:'Perineum', aliases:['perineum','perineal region'] },
      { label:'External genitalia', aliases:['external genitalia','scrotum','penis','vulva'] },
      { label:'Rectum and anal canal', aliases:['rectum','anal canal'] },
      { label:'General pelvis and perineum', aliases:['pelvis and perineum','pelvis','pelvic region'] }
    ]},
    { id:'upper_limb', label:'Upper limb', aliases:['upper limb'], parts:[
      { label:'Pectoral girdle and shoulder', aliases:['pectoral girdle','pectoral region','shoulder','scapular region','clavicular region'] },
      { label:'Axilla', aliases:['axilla','axillary region'] },
      { label:'Arm', aliases:['arm','brachial region'] },
      { label:'Elbow', aliases:['elbow','cubital region','cubital fossa'] },
      { label:'Forearm', aliases:['forearm','antebrachial region'] },
      { label:'Wrist', aliases:['wrist','carpal region'] },
      { label:'Hand', aliases:['hand','palmar region','dorsum of hand','finger*','digit*'] },
      { label:'General upper limb', aliases:['upper limb'] }
    ]},
    { id:'lower_limb', label:'Lower limb', aliases:['lower limb'], parts:[
      { label:'Gluteal region and hip', aliases:['gluteal region','gluteal','buttock','hip'] },
      { label:'Groin and femoral triangle', aliases:['groin','inguinal region','femoral triangle'] },
      { label:'Thigh', aliases:['thigh','femoral region'] },
      { label:'Knee and popliteal fossa', aliases:['knee','popliteal fossa','popliteal region'] },
      { label:'Leg', aliases:['leg','crural region'] },
      { label:'Ankle', aliases:['ankle','talocrural region'] },
      { label:'Foot', aliases:['foot','plantar region','dorsum of foot','toe*'] },
      { label:'General lower limb', aliases:['lower limb'] }
    ]},
    { id:'cns', label:'Central nervous system', aliases:['central nervous system','cns'], parts:[
      { label:'Cerebrum', aliases:['cerebrum','cerebral hemisphere*','cerebral cortex'] },
      { label:'Diencephalon', aliases:['diencephalon','thalamus','hypothalamus'] },
      { label:'Brainstem', aliases:['brainstem','midbrain','pons','medulla oblongata'] },
      { label:'Cerebellum', aliases:['cerebellum'] },
      { label:'Ventricular system and meninges', aliases:['ventricular system','ventricle*','meninges','meningeal space*'] },
      { label:'Spinal cord', aliases:['spinal cord'] },
      { label:'General central nervous system', aliases:['central nervous system','cns','brain'] }
    ]},
    { id:'general', label:'General anatomy', aliases:['general anatomy'], parts:[
      { label:'General / uncategorized', aliases:['general anatomy'] }
    ]}
  ],
  structure_types: [
    { label:'Bones', aliases:['bone','osseous structure'] },
    { label:'Joints', aliases:['joint','articulation'] },
    { label:'Cartilage', aliases:['cartilage'] },
    { label:'Ligaments', aliases:['ligament'] },
    { label:'Muscles', aliases:['muscle','skeletal muscle','smooth muscle'] },
    { label:'Tendons and aponeuroses', aliases:['tendon','aponeurosis'] },
    { label:'Fasciae', aliases:['fascia','fascial structure'] },
    { label:'Arteries', aliases:['artery','arterial branch','arterial structure'] },
    { label:'Veins', aliases:['vein','venous structure'] },
    { label:'Blood vessels (unspecified)', aliases:['blood vessel','vessel'] },
    { label:'Lymphatics', aliases:['lymphatic vessel','lymph node','lymphatic structure'] },
    { label:'Nerves and ganglia', aliases:['nerve','ganglion','nerve plexus','plexus'] },
    { label:'Organs and viscera', aliases:['organ','viscus','visceral structure'] },
    { label:'Glands', aliases:['gland'] },
    { label:'Ducts and passages', aliases:['duct','canal','meatus','foramen','passage'] },
    { label:'Bursae and spaces', aliases:['bursa','space','cavity','compartment'] },
    { label:'Membranes and meninges', aliases:['membrane','meninx','meninges'] },
    { label:'Other structures', aliases:['structure','other'] }
  ]
};

function getAnatomyStudyTaxonomy(){
  return anatomyStudyTaxonomyConfig && Array.isArray(anatomyStudyTaxonomyConfig.regions)
    ? anatomyStudyTaxonomyConfig
    : DEFAULT_ANATOMY_STUDY_TAXONOMY;
}

function studyTaxonomyPatternMatches(rawText, rawPattern){
  const text = normalizeStudyTaxonomyText(rawText);
  let pattern = normalizeStudyTaxonomyText(rawPattern);
  if(!text || !pattern) return false;
  const wildcard = pattern.endsWith('*');
  if(wildcard) pattern = pattern.slice(0, -1).trim();
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const suffix = wildcard ? '[a-z0-9]*' : '';
  return new RegExp(`(?:^|\\b)${escaped}${suffix}(?=\\b|$)`, 'i').test(text);
}

function matchAnatomyStudyRegionLabel(rawRegion){
  const taxonomy = getAnatomyStudyTaxonomy();
  const raw = normalizeStudyTaxonomyText(rawRegion);
  if(!raw) return null;
  const specificMatches = [];
  const majorMatches = [];
  for(const region of (taxonomy.regions || [])){
    if(region.id === 'general') continue;
    for(const part of (region.parts || [])){
      const specificAliases = (part.aliases || []).filter(alias => !((region.aliases || []).includes(alias)));
      for(const alias of specificAliases){
        if(studyTaxonomyPatternMatches(raw, alias)){
          const normalizedAlias = normalizeStudyTaxonomyText(alias).replace(/\*$/, '');
          specificMatches.push({ major:region.label, part:part.label, specificity:200 + normalizedAlias.length });
        }
      }
    }
    for(const alias of (region.aliases || [])){
      if(studyTaxonomyPatternMatches(raw, alias)){
        const fallback = (region.parts || []).find(part => /^General/.test(part.label)) || (region.parts || []).slice(-1)[0];
        const normalizedAlias = normalizeStudyTaxonomyText(alias).replace(/\*$/, '');
        majorMatches.push({ major:region.label, part:fallback?.label || region.label, specificity:100 + normalizedAlias.length });
      }
    }
  }
  const matches = specificMatches.length ? specificMatches : majorMatches;
  if(!matches.length) return null;
  matches.sort((a,b)=>b.specificity-a.specificity);
  return matches[0];
}

function getExplicitAnatomyStudyTaxonomy(record){
  const raw = record?.study_taxonomy || record?.studyTaxonomy || record?.learning?.study_taxonomy || null;
  if(!raw || typeof raw !== 'object') return null;
  const major = String(raw.region || raw.major_region || raw.majorRegion || '').trim();
  const part = String(raw.part || raw.subregion || raw.part_of_region || raw.partOfRegion || '').trim();
  const structure = String(raw.structure_type || raw.structureType || '').trim();
  return major || part || structure ? { major, part, structure } : null;
}

function classifyAnatomyStudyLocation(record){
  const explicit = getExplicitAnatomyStudyTaxonomy(record);
  if(explicit?.major){
    return { major:explicit.major, part:explicit.part || `General ${explicit.major.toLowerCase()}` };
  }
  const regionValues = arrayValue(record?.region).map(value => String(value || '').trim()).filter(Boolean);
  const matches = [];
  regionValues.forEach((value, index)=>{
    const hit = matchAnatomyStudyRegionLabel(value);
    if(hit) matches.push({ ...hit, index });
  });
  if(matches.length){
    matches.sort((a,b)=>b.specificity-a.specificity || a.index-b.index);
    return { major:matches[0].major, part:matches[0].part };
  }
  // System is only a fallback when the dataset has no usable topographic region.
  const systems = arrayValue(record?.system).map(value => String(value || '').trim()).filter(Boolean);
  for(const value of systems){
    const hit = matchAnatomyStudyRegionLabel(value);
    if(hit) return { major:hit.major, part:hit.part };
  }
  return { major:'General anatomy', part:'General / uncategorized' };
}

function getAnatomyStudyMajorRegion(record){
  return classifyAnatomyStudyLocation(record).major;
}

function getAnatomyStudySubregion(record){
  return classifyAnatomyStudyLocation(record).part;
}

function getAnatomyStudyStructureGroup(record){
  const explicit = getExplicitAnatomyStudyTaxonomy(record);
  if(explicit?.structure) return explicit.structure;
  const type = String(record?.type || '').trim();
  const taxonomy = getAnatomyStudyTaxonomy();
  const matches = [];
  for(const group of (taxonomy.structure_types || [])){
    if(group.label === 'Other structures') continue;
    for(const alias of (group.aliases || [])){
      if(studyTaxonomyPatternMatches(type, alias)){
        matches.push({ label:group.label, specificity:normalizeStudyTaxonomyText(alias).replace(/\*$/, '').length });
      }
    }
  }
  matches.sort((a,b)=>b.specificity-a.specificity);
  return matches[0]?.label || 'Other structures';
}

function getAnatomyStudyTaxonomyOrder(key){
  const taxonomy = getAnatomyStudyTaxonomy();
  if(key === '__study_region_major') return (taxonomy.regions || []).map(item => item.label);
  if(key === '__study_region_part') return (taxonomy.regions || []).flatMap(item => (item.parts || []).map(part => part.label));
  if(key === '__study_structure_group') return (taxonomy.structure_types || []).map(item => item.label);
  return [];
}

function sortStudyTaxonomyOptions(key, values){
  const order = getAnatomyStudyTaxonomyOrder(key);
  const index = new Map(order.map((value, idx)=>[value, idx]));
  return [...new Set((values || []).map(v=>String(v || '').trim()).filter(Boolean))].sort((a,b)=>{
    const ai = index.has(a) ? index.get(a) : Number.MAX_SAFE_INTEGER;
    const bi = index.has(b) ? index.get(b) : Number.MAX_SAFE_INTEGER;
    return ai-bi || a.localeCompare(b);
  });
}

function getStudyHierarchyValue(row, key){
  if(key === '__study_region_major') return String(row?._studyRegionMajor || '').trim();
  if(key === '__study_region_part') return String(row?._studyRegionPart || '').trim();
  if(key === '__study_structure_group') return String(row?._studyStructureGroup || '').trim();
  return '';
}

function buildAuthoritativeAnatomyStudyRows(){
  const structures = Array.isArray(anatomyStructureDataset?.structures) ? anatomyStructureDataset.structures : [];
  return structures.map(record=>{
    const flat = flattenAnatomyStructure(record);
    const studyRegionMajor = getAnatomyStudyMajorRegion(record);
    const studyRegionPart = getAnatomyStudySubregion(record);
    const studyStructureGroup = getAnatomyStudyStructureGroup(record);
    const muscleRow = String(record?.type || '') === 'muscle'
      ? (anatomyMuscleToLegacyRows(record)?.[0] || {})
      : {};
    const learning = record?.learning || {};
    return {
      id: flat.id,
      english_term: flat.english_term || String(muscleRow.english_muscle_name || '').trim(),
      german_term: flat.german_term || String(muscleRow.german_muscle_name || '').trim(),
      slovak_term: flat.slovak_term || '',
      latin_term: flat.latin_term || String(muscleRow.latin_muscle_name || '').trim(),
      region: flat.region || String(muscleRow.region || '').trim(),
      type: flat.type || String(muscleRow.category || '').trim(),
      system: flat.system,
      key_features: flat.key_features,
      clinical_notes: flat.clinical_notes,
      study_definition: [flat.key_features, flat.clinical_notes].filter(Boolean).join(' | '),
      common_confusions: arrayValue(learning.common_confusions).join('; '),
      course_tags: flat.course_tags,
      review_status: flat.exam_importance,
      muscle_origin: String(muscleRow.origo || '').trim(),
      muscle_insertion: String(muscleRow.insercio || '').trim(),
      muscle_innervation: String(muscleRow.innervation || '').trim(),
      muscle_blood_supply: String(muscleRow.blood_supply || '').trim(),
      muscle_actions: String(muscleRow.movement_function || muscleRow.type_of_movement || '').trim(),
      muscle_categories: String(muscleRow.category || '').trim(),
      _studyCategory: flat.type || String(muscleRow.category || '').trim(),
      _studyRegionMajor: studyRegionMajor,
      _studyRegionPart: studyRegionPart,
      _studyStructureGroup: studyStructureGroup,
      _anatomySource: 'anatomy_structures_core_elaborated.json'
    };
  }).filter(row=>row.id && (row.english_term || row.latin_term || row.german_term || row.slovak_term));
}

function buildAuthoritativeAnatomyQuestionRows(){
  const rows = [];
  const addQuestion = (question, origin, fallbackIndex)=>{
    const prompt = String(question?.prompt || '').trim();
    const answer = String(question?.correct_answer || '').trim();
    if(!prompt || !answer) return;
    const sourceId = String(question?.question_id || question?.id || `${origin}-${fallbackIndex}`).trim();
    rows.push({
      question_id: sourceId,
      prompt,
      correct_answer: answer,
      correct_answer_latin: String(question?.correct_answer_latin || '').trim(),
      correct_answer_german: String(question?.correct_answer_german || '').trim(),
      correct_answer_slovak: String(question?.correct_answer_slovak || '').trim(),
      explanation: String(question?.explanation || '').trim(),
      type: String(question?.type || question?.relation_type || origin).trim(),
      relation_type: String(question?.relation_type || '').trim(),
      generation_rule: String(question?.generation_rule || '').trim(),
      concept_ids: arrayValue(question?.concept_ids).join('; '),
      origin,
      _studyCategory: String(question?.type || question?.relation_type || origin).trim(),
      _anatomySource: origin === 'seed'
        ? 'anatomy_structures_question_bank_seed.json'
        : 'anatomy_structures_question_bank_generated.json'
    });
  };
  anatomyStructureQuestionBank.forEach((question, index)=>addQuestion(question, 'seed', index));
  anatomyStructureGeneratedQuestionBank
    .filter(question=>question?.quiz_eligible === true)
    .forEach((question, index)=>addQuestion(question, 'graph', index));
  return rows;
}

async function loadClinicalCorrelations(){
  try{
    await clinicalCorrelationService.ensureLoaded();
    clinicalCorrelationDataset = clinicalCorrelationService.dataset;
    clinicalCorrelations = clinicalCorrelationService.getAll();
    clinicalCorrelationSynonyms = clinicalCorrelationService.synonyms || {};
    clinicalCorrelationIndex = clinicalCorrelationService.index || [];
    clinicalCorrelationLoadState.loaded = true;
    clinicalCorrelationLoadState.failed = false;
  }catch(error){
    console.warn('Clinical correlations load failed:', error?.message || error);
    clinicalCorrelationDataset = null;
    clinicalCorrelations = [];
    clinicalCorrelationSynonyms = {};
    clinicalCorrelationIndex = [];
    clinicalCorrelationLoadState.loaded = false;
    clinicalCorrelationLoadState.failed = true;
    throw error;
  }
}

async function ensureClinicalCorrelationsLoaded(){
  if(clinicalCorrelationLoadState.loaded) return clinicalCorrelations;
  if(clinicalCorrelationLoadState.loadPromise) return clinicalCorrelationLoadState.loadPromise;
  clinicalCorrelationLoadState.loadPromise = loadClinicalCorrelations().finally(()=>{
    clinicalCorrelationLoadState.loadPromise = null;
  });
  await clinicalCorrelationLoadState.loadPromise;
  return clinicalCorrelations;
}

// --- Biophysics True/False loader ---
const BIOPHYSICS_TF_FILE = "terminology/biophysics.csv";
const BIOPHYSICS_TF_AUTO_NEXT_KEY = "biophysics_tf/auto_next_v1";
const BIOPHYSICS_TF_KEYBINDS_KEY = "biophysics_tf/keybinds_v1";
const BIOPHYSICS_TF_DEFAULT_KEYBINDS = {
  truePrimary: "t",
  trueSecondary: "1",
  falsePrimary: "f",
  falseSecondary: "0",
  next: "enter"
};
let biophysicsTfItems = [];
const biophysicsTfState = {
  pool: [],
  index: 0,
  score: 0,
  answered: false,
  current: null,
  autoNextTimer: null
};

function getBiophysicsTfAutoNextEnabled(){
  const raw = localStorage.getItem(BIOPHYSICS_TF_AUTO_NEXT_KEY);
  if(raw === null) return true;
  return raw === "1";
}

function setBiophysicsTfAutoNextEnabled(enabled){
  const val = !!enabled;
  localStorage.setItem(BIOPHYSICS_TF_AUTO_NEXT_KEY, val ? "1" : "0");
  const el = document.getElementById("biophysics-tf-auto-next");
  if(el) el.checked = val;
}

function normalizeBiophysicsTfKey(value){
  const raw = String(value || "").trim().toLowerCase();
  if(!raw) return "";
  if(raw === "spacebar") return " ";
  if(raw === "space") return " ";
  if(raw === "return") return "enter";
  if(raw === "esc") return "escape";
  return raw;
}

function getBiophysicsTfKeybinds(){
  try{
    const raw = localStorage.getItem(BIOPHYSICS_TF_KEYBINDS_KEY);
    if(!raw) return { ...BIOPHYSICS_TF_DEFAULT_KEYBINDS };
    const parsed = JSON.parse(raw);
    return {
      truePrimary: normalizeBiophysicsTfKey(parsed.truePrimary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.truePrimary,
      trueSecondary: normalizeBiophysicsTfKey(parsed.trueSecondary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.trueSecondary,
      falsePrimary: normalizeBiophysicsTfKey(parsed.falsePrimary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.falsePrimary,
      falseSecondary: normalizeBiophysicsTfKey(parsed.falseSecondary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.falseSecondary,
      next: normalizeBiophysicsTfKey(parsed.next) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.next
    };
  }catch(e){
    return { ...BIOPHYSICS_TF_DEFAULT_KEYBINDS };
  }
}

function setBiophysicsTfKeybinds(nextKeybinds){
  const merged = {
    ...BIOPHYSICS_TF_DEFAULT_KEYBINDS,
    ...(nextKeybinds || {})
  };
  const normalized = {
    truePrimary: normalizeBiophysicsTfKey(merged.truePrimary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.truePrimary,
    trueSecondary: normalizeBiophysicsTfKey(merged.trueSecondary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.trueSecondary,
    falsePrimary: normalizeBiophysicsTfKey(merged.falsePrimary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.falsePrimary,
    falseSecondary: normalizeBiophysicsTfKey(merged.falseSecondary) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.falseSecondary,
    next: normalizeBiophysicsTfKey(merged.next) || BIOPHYSICS_TF_DEFAULT_KEYBINDS.next
  };
  localStorage.setItem(BIOPHYSICS_TF_KEYBINDS_KEY, JSON.stringify(normalized));
  renderBiophysicsTfKeybindInputs();
  renderBiophysicsTfShortcutSummary();
}

function formatBiophysicsTfKeyLabel(key){
  const normalized = normalizeBiophysicsTfKey(key);
  if(normalized === " ") return "Space";
  if(normalized === "enter") return "Enter";
  if(normalized === "escape") return "Esc";
  if(normalized.length === 1) return normalized.toUpperCase();
  return normalized.charAt(0).toUpperCase() + normalized.slice(1);
}

function renderBiophysicsTfShortcutSummary(){
  const el = document.getElementById("biophysics-tf-shortcuts");
  if(!el) return;
  const keybinds = getBiophysicsTfKeybinds();
  const trueKeys = [keybinds.truePrimary, keybinds.trueSecondary].filter(Boolean).map(formatBiophysicsTfKeyLabel).join(" or ");
  const falseKeys = [keybinds.falsePrimary, keybinds.falseSecondary].filter(Boolean).map(formatBiophysicsTfKeyLabel).join(" or ");
  el.textContent = `Shortcuts: ${trueKeys} = ${tOr("biophysics_true", "True")}, ${falseKeys} = ${tOr("biophysics_false", "False")}, ${formatBiophysicsTfKeyLabel(keybinds.next)} = ${tOr("next", "Next")} (after answer).`;
}

function renderBiophysicsTfKeybindInputs(){
  const keybinds = getBiophysicsTfKeybinds();
  const fieldMap = {
    "biophysics-key-true-primary": keybinds.truePrimary,
    "biophysics-key-true-secondary": keybinds.trueSecondary,
    "biophysics-key-false-primary": keybinds.falsePrimary,
    "biophysics-key-false-secondary": keybinds.falseSecondary,
    "biophysics-key-next": keybinds.next
  };
  Object.entries(fieldMap).forEach(([id, value])=>{
    const el = document.getElementById(id);
    if(el) el.value = formatBiophysicsTfKeyLabel(value);
  });
}

function parseBooleanCell(value){
  const v = String(value || "").trim().toLowerCase();
  if(["true", "t", "1", "yes", "y"].includes(v)) return true;
  if(["false", "f", "0", "no", "n"].includes(v)) return false;
  return null;
}

function capitalizeBiophysicsSentence(value){
  const text = String(value || "");
  return text.replace(/^([a-z])/, (match) => match.toUpperCase());
}

function getBiophysicsTfText(item, kind){
  const lang = normalizeLanguage(state.language);
  if(kind === "statement"){
    if(lang === "Slovensky" && item.statementSk) return capitalizeBiophysicsSentence(item.statementSk);
    return capitalizeBiophysicsSentence(item.statementEn || item.statementSk || "");
  }
  if(lang === "Slovensky" && item.reasoningSk) return item.reasoningSk;
  return item.reasoningEn || item.reasoningSk || "";
}

function setBiophysicsTfAnswerButtonsDisabled(disabled){
  const trueBtn = document.getElementById("biophysics-answer-true");
  const falseBtn = document.getElementById("biophysics-answer-false");
  if(trueBtn) trueBtn.disabled = !!disabled;
  if(falseBtn) falseBtn.disabled = !!disabled;
}

function clearBiophysicsTfAutoNextTimer(){
  if(biophysicsTfState.autoNextTimer){
    clearTimeout(biophysicsTfState.autoNextTimer);
    biophysicsTfState.autoNextTimer = null;
  }
}

function renderBiophysicsTfQuestion(){
  const statementEl = document.getElementById("biophysics-tf-statement");
  const progressEl = document.getElementById("biophysics-tf-progress");
  const feedbackEl = document.getElementById("biophysics-tf-feedback");
  if(!statementEl || !progressEl || !feedbackEl) return;
  clearBiophysicsTfAutoNextTimer();

  if(!biophysicsTfState.pool.length){
    biophysicsTfState.current = null;
    biophysicsTfState.answered = false;
    statementEl.textContent = tOr("biophysics_no_statements_loaded", "No biophysics statements loaded.");
    feedbackEl.textContent = "";
    progressEl.textContent = "0 / 0";
    setBiophysicsTfAnswerButtonsDisabled(true);
    return;
  }

  if(biophysicsTfState.index >= biophysicsTfState.pool.length){
    biophysicsTfState.current = null;
    biophysicsTfState.answered = true;
    statementEl.textContent = tOr("biophysics_session_finished", "Session finished.");
    feedbackEl.textContent = `${tOr("biophysics_final_score", "Final score")}: ${biophysicsTfState.score} / ${biophysicsTfState.pool.length}`;
    progressEl.textContent = `${biophysicsTfState.pool.length} / ${biophysicsTfState.pool.length} | ${tOr("score", "Score")}: ${biophysicsTfState.score}`;
    setBiophysicsTfAnswerButtonsDisabled(true);
    return;
  }

  biophysicsTfState.current = biophysicsTfState.pool[biophysicsTfState.index] || null;
  biophysicsTfState.answered = false;
  statementEl.textContent = getBiophysicsTfText(biophysicsTfState.current, "statement") || tOr("biophysics_no_statement", "(No statement)");
  feedbackEl.textContent = "";
  progressEl.textContent = `${biophysicsTfState.index + 1} / ${biophysicsTfState.pool.length} | ${tOr("score", "Score")}: ${biophysicsTfState.score}`;
  setBiophysicsTfAnswerButtonsDisabled(false);
}

function answerBiophysicsTf(userAnswer){
  const feedbackEl = document.getElementById("biophysics-tf-feedback");
  const progressEl = document.getElementById("biophysics-tf-progress");
  const autoNextEl = document.getElementById("biophysics-tf-auto-next");
  const current = biophysicsTfState.current;
  if(!feedbackEl || !progressEl || !current || biophysicsTfState.answered) return;
  clearBiophysicsTfAutoNextTimer();

  biophysicsTfState.answered = true;
  const isCorrect = !!userAnswer === !!current.correct;
  if(isCorrect){
    biophysicsTfState.score += 1;
    feedbackEl.textContent = `${tOr("correct", "Correct")}.`;
    if(autoNextEl && autoNextEl.checked){
      const answeredIndex = biophysicsTfState.index;
      biophysicsTfState.autoNextTimer = setTimeout(()=>{
        if(
          biophysicsTfState.answered &&
          biophysicsTfState.index === answeredIndex &&
          biophysicsTfState.current
        ){
          nextBiophysicsTfQuestion();
        }
      }, 2000);
    }
  }else{
    const reasoning = getBiophysicsTfText(current, "reasoning");
    feedbackEl.textContent = reasoning ? `${tOr("incorrect", "Incorrect")}. ${reasoning}` : `${tOr("incorrect", "Incorrect")}.`;
  }
  progressEl.textContent = `${biophysicsTfState.index + 1} / ${biophysicsTfState.pool.length} | ${tOr("score", "Score")}: ${biophysicsTfState.score}`;
  setBiophysicsTfAnswerButtonsDisabled(true);
}

function nextBiophysicsTfQuestion(){
  const feedbackEl = document.getElementById("biophysics-tf-feedback");
  clearBiophysicsTfAutoNextTimer();
  if(!biophysicsTfState.pool.length) return;
  if(!biophysicsTfState.answered){
    if(feedbackEl) feedbackEl.textContent = tOr("biophysics_select_true_false_first", "Select True or False first.");
    return;
  }
  biophysicsTfState.index += 1;
  renderBiophysicsTfQuestion();
}

function handleBiophysicsTfKeyboard(event){
  const screen = document.getElementById("screen-biophysics-tf");
  if(!screen || screen.classList.contains("hidden")) return;

  const target = event.target;
  const tag = target && target.tagName ? String(target.tagName).toLowerCase() : "";
  const isTypingTarget =
    tag === "input" ||
    tag === "textarea" ||
    tag === "select" ||
    (target && target.isContentEditable);
  if(isTypingTarget) return;

  const key = String(event.key || "").toLowerCase();
  const keybinds = getBiophysicsTfKeybinds();
  const trueKeys = new Set([keybinds.truePrimary, keybinds.trueSecondary].filter(Boolean));
  const falseKeys = new Set([keybinds.falsePrimary, keybinds.falseSecondary].filter(Boolean));
  if(trueKeys.has(key) && !biophysicsTfState.answered){
    event.preventDefault();
    answerBiophysicsTf(true);
    return;
  }
  if(falseKeys.has(key) && !biophysicsTfState.answered){
    event.preventDefault();
    answerBiophysicsTf(false);
    return;
  }
  if(key === keybinds.next && biophysicsTfState.answered){
    event.preventDefault();
    nextBiophysicsTfQuestion();
  }
}

function bindBiophysicsTfKeybindInput(id, keyName){
  const el = document.getElementById(id);
  if(!el) return;
  el.addEventListener("keydown", (event)=>{
    event.preventDefault();
    event.stopPropagation();
    const current = getBiophysicsTfKeybinds();
    if(event.key === "Tab") return;
    if(event.key === "Backspace" || event.key === "Delete"){
      current[keyName] = BIOPHYSICS_TF_DEFAULT_KEYBINDS[keyName];
    }else{
      current[keyName] = normalizeBiophysicsTfKey(event.key);
    }
    setBiophysicsTfKeybinds(current);
    el.focus();
  });
  el.addEventListener("focus", ()=> el.select());
}

async function ensureBiophysicsTfLoaded(){
  if(biophysicsTfItems.length) return biophysicsTfItems;
  try{
    const txt = await loadBaseFile(BIOPHYSICS_TF_FILE);
    const rows = parseCSVLines(txt);
    const parsed = rowsToObjectsWithHeaders(rows);
    const items = [];
    for(const obj of (parsed.objects || [])){
      const correct = parseBooleanCell(obj.true_or_false);
      if(correct === null) continue;
      const statementEn = normalizeWhitespace(obj.statement_en);
      const statementSk = normalizeWhitespace(obj.statement_sk);
      const reasoningEn = normalizeWhitespace(obj.reasoning_en);
      const reasoningSk = normalizeWhitespace(obj.reasoning_sk);
      if(!statementEn && !statementSk) continue;
      items.push({
        statementEn,
        statementSk,
        correct,
        reasoningEn,
        reasoningSk
      });
    }
    biophysicsTfItems = items;
  }catch(e){
    console.warn("Biophysics True/False load failed:", e.message || e);
    biophysicsTfItems = [];
  }
  return biophysicsTfItems;
}

function startBiophysicsTfSession(){
  const trueBtn = document.getElementById("biophysics-answer-true");
  const falseBtn = document.getElementById("biophysics-answer-false");
  const nextBtn = document.getElementById("biophysics-tf-next");
  const autoNextEl = document.getElementById("biophysics-tf-auto-next");
  if(trueBtn) trueBtn.textContent = "True";
  if(falseBtn) falseBtn.textContent = "False";
  if(nextBtn) nextBtn.textContent = "Next Enter";
  if(autoNextEl) autoNextEl.checked = getBiophysicsTfAutoNextEnabled();

  clearBiophysicsTfAutoNextTimer();
  biophysicsTfState.pool = biophysicsTfItems.slice();
  shuffle(biophysicsTfState.pool);
  biophysicsTfState.index = 0;
  biophysicsTfState.score = 0;
  biophysicsTfState.answered = false;
  biophysicsTfState.current = null;
  renderBiophysicsTfQuestion();
}

// --- UI wiring and i18n ---
let state = {
  language: localStorage.getItem('app_language') || 'English',
  currentUser: null,
  currentUserEmail: null,
  labParameters: {
    query: '',
    selectedTagKeys: new Set(),
    debounceTimer: null
  }
};

const ENTRY_CATEGORY_DATASETS = {
  anatomy: ["anatomy", "muscles"],
  physiology: ["physiology"],
  diagnostics_procedures: ["diagnostic_methods", "procedures"],
  disease_and_symptoms: ["disease_and_symptoms"],
  lab_parameters: ["lab_parameters"],
  latin: ["latin_units", "latin_greek", "latin_abbreviations", "latin_remedies"],
  microorganisms: ["microorganisms"]
};
const entryDatasetHeadersCache = new Map();
const entryDatasetExampleRowCache = new Map();
let entryFieldsRenderSeq = 0;

function getDatasetAdapterByKey(datasetKey){
  return (DATASET_ADAPTERS || []).find(spec => String(spec && spec.key || "") === String(datasetKey || "")) || null;
}

function getEntryCategory(){
  const select = document.getElementById("entry-category");
  const value = String((select && select.value) || "anatomy");
  return ENTRY_CATEGORY_DATASETS[value] ? value : "anatomy";
}

function getEntryDatasetOptionsForCategory(categoryKey){
  const keys = ENTRY_CATEGORY_DATASETS[String(categoryKey || "")] || [];
  return keys
    .map(key => getDatasetAdapterByKey(key))
    .filter(Boolean)
    .map(spec => ({ key: String(spec.key), label: localizeDatasetLabel(spec.key, String(spec.label || spec.key)) }));
}

function getEntrySelectedDatasetKey(){
  const category = getEntryCategory();
  const options = getEntryDatasetOptionsForCategory(category);
  const selected = String((document.getElementById("entry-source") || {}).value || "");
  if(options.some(opt => opt.key === selected)) return selected;
  return options.length ? options[0].key : "";
}

function isEntryTextareaField(header){
  const h = String(header || "").toLowerCase();
  return /notes|definition|causes|indications|contraindications|complications|features|differentials|treatment|diagnostics|description|regulation|steps|what_it_is|post_procedure|adverse_effects|interactions|physiological_role/i.test(h);
}

function normalizeHeaderList(rawHeaders){
  const seen = new Set();
  const out = [];
  for(const raw of (rawHeaders || [])){
    const h = String(raw || "").replace(/^\uFEFF/, "").trim();
    if(!h) continue;
    if(String(h).toLowerCase() === "id") continue;
    if(seen.has(h)) continue;
    seen.add(h);
    out.push(h);
  }
  return out;
}

async function loadEntryHeadersForDataset(datasetKey){
  const key = String(datasetKey || "");
  if(!key) return [];
  if(entryDatasetHeadersCache.has(key)) return entryDatasetHeadersCache.get(key) || [];
  const spec = getDatasetAdapterByKey(key);
  if(!spec || !spec.file){
    entryDatasetHeadersCache.set(key, []);
    return [];
  }
  try{
    const txt = await loadBaseFile(spec.file);
    const rows = parseCSVLines(txt || "");
    const headers = normalizeHeaderList((rows && rows[0]) || []);
    entryDatasetHeadersCache.set(key, headers);
    return headers;
  }catch(e){
    console.warn("Entry headers load failed for dataset:", key, e);
    entryDatasetHeadersCache.set(key, []);
    return [];
  }
}

async function loadEntryExampleRowForDataset(datasetKey){
  const key = String(datasetKey || "");
  if(!key) return {};
  if(entryDatasetExampleRowCache.has(key)) return entryDatasetExampleRowCache.get(key) || {};
  const spec = getDatasetAdapterByKey(key);
  if(!spec || !spec.file){
    entryDatasetExampleRowCache.set(key, {});
    return {};
  }
  try{
    const txt = await loadBaseFile(spec.file);
    const rows = parseCSVLines(txt || "");
    if(!rows || rows.length < 2){
      entryDatasetExampleRowCache.set(key, {});
      return {};
    }
    const parsed = rowsToObjectsWithHeaders(rows);
    const first = (parsed.objects && parsed.objects[0]) ? parsed.objects[0] : {};
    const example = {};
    for(const [col, value] of Object.entries(first || {})){
      example[String(col || "").trim()] = String(value || "").trim();
    }
    entryDatasetExampleRowCache.set(key, example);
    return example;
  }catch(e){
    console.warn("Entry example row load failed for dataset:", key, e);
    entryDatasetExampleRowCache.set(key, {});
    return {};
  }
}

async function renderEntryCategoryFields(){
  const renderSeq = ++entryFieldsRenderSeq;
  const sourceWrap = document.getElementById("entry-source-wrap");
  const sourceSelect = document.getElementById("entry-source");
  const fieldsWrap = document.getElementById("entry-dynamic-fields");
  if(!sourceWrap || !sourceSelect || !fieldsWrap) return;

  const category = getEntryCategory();
  const options = getEntryDatasetOptionsForCategory(category);
  if(!options.length){
    sourceWrap.classList.add("hidden");
    fieldsWrap.innerHTML = `<p class="muted">No dataset is mapped for this category.</p>`;
    return;
  }

  const previousSelected = String(sourceSelect.value || "");
  sourceSelect.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  if(options.some(opt => opt.key === previousSelected)) sourceSelect.value = previousSelected;
  else sourceSelect.value = options[0].key;
  sourceWrap.classList.toggle("hidden", options.length <= 1);

  const datasetKey = String(sourceSelect.value || "");
  const headers = await loadEntryHeadersForDataset(datasetKey);
  const exampleRow = await loadEntryExampleRowForDataset(datasetKey);
  if(renderSeq !== entryFieldsRenderSeq) return;
  if(!headers.length){
    fieldsWrap.innerHTML = `<p class="muted" style="margin-top:8px">No editable fields found in selected dataset.</p>`;
    return;
  }

  fieldsWrap.innerHTML = [
    `<div class="small" style="margin-top:8px">Fields from selected CSV schema (${escapeHTML(datasetKey)})</div>`,
    ...headers.map(header => {
      const label = formatHeaderLabel(header);
      const example = String(exampleRow[header] || "").trim();
      const placeholder = example ? `${label} (${example})` : `${label}`;
      if(isEntryTextareaField(header)){
        return `<textarea data-entry-col="${escapeHTML(header)}" placeholder="${escapeHTML(placeholder)}"></textarea>`;
      }
      return `<input data-entry-col="${escapeHTML(header)}" placeholder="${escapeHTML(placeholder)}" />`;
    })
  ].join("");
}

// ===== Language handling =====
const LANG_CANON = {
  'english':'English',
  'en':'English',
  'deutch':'Deutsch',
  'deutsch':'Deutsch',
  'german':'Deutsch',
  'slovensky':'Slovensky',
  'slovak':'Slovensky'
};

function normalizeLanguage(lang){
  const raw = String(lang || '').trim();
  if(!raw) return 'English';
  const key = raw.toLowerCase();
  return LANG_CANON[key] || raw;
}

function normalizeTheme(theme){
  const raw = String(theme || "").trim().toLowerCase();
  return raw === "dark" ? "dark" : "light";
}

function refreshThemeButtons(){
  const theme = normalizeTheme(document.body.getAttribute("data-theme") || localStorage.getItem(APP_THEME_KEY) || "light");
  const lightBtn = document.getElementById("theme-light");
  const darkBtn = document.getElementById("theme-dark");
  if(lightBtn) lightBtn.classList.toggle("active", theme === "light");
  if(darkBtn) darkBtn.classList.toggle("active", theme === "dark");
}

function applyTheme(theme, opts = {}){
  const { persist = true } = opts;
  const next = normalizeTheme(theme);
  document.body.setAttribute("data-theme", next);
  if(persist){
    localStorage.setItem(APP_THEME_KEY, next);
    if(isProfileSessionActive()){
      userProfile.settings.app_theme = next;
      markProfileDirty();
    }
  }
  refreshThemeButtons();
}

function getBaseSearchField(){
  const lang = normalizeLanguage(state.language);
  if(lang === 'Deutsch') return 'german_translation';
  if(lang === 'Slovensky') return 'slovak_translation';
  return 'english_translation';
}

function getUserSearchField(){
  const lang = normalizeLanguage(state.language);
  if(lang === 'Deutsch') return 'german';
  if(lang === 'Slovensky') return 'slovak';
  return 'english';
}

const BASE_SEARCH_FIELDS = [
  "latin_translation",
  "english_translation",
  "german_translation",
  "slovak_translation",
  "english_definition",
  "german_definition",
  "slovak_definition",
  "genitive",
  "accusative"
];

const USER_SEARCH_FIELDS = [
  "latin",
  "english",
  "german",
  "slovak",
  "notes"
];
const USER_LC_SEARCH_FIELDS = [...USER_SEARCH_FIELDS];
const SEARCH_MIN_QUERY_LEN = 2;
const SEARCH_DEBOUNCE_MS = 180;
const SEARCH_MAX_RESULTS = 60;

const USER_FIELD_MAP = {
  english_translation: "english",
  german_translation: "german",
  slovak_translation: "slovak",
  latin_translation: "latin"
};

const LANGUAGE_FIELD_EQUIVALENTS = {
  english_translation: [
    "english_translation",
    "english_description",
    "english_definition"
  ],
  german_translation: [
    "german_translation",
    "german_description",
    "german_definition"
  ],
  slovak_translation: [
    "slovak_translation",
    "slovak_description",
    "slovak_definition"
  ],
  latin_translation: [
    "latin_translation",
    "latin_term",
    "full_form",
    "name"
  ]
};

function includesQuery(value, query){
  const hay = String(value || "").toLowerCase();
  const needle = String(query || "").toLowerCase();
  if(!needle) return true;
  if(hay.includes(needle)) return true;
  return normalizeSearchLoose(hay).includes(normalizeSearchLoose(needle));
}

const SEARCH_LOOSE_CACHE = new Map();
const INDEXED_DIGIT_MAP = {
  "Ã¢â€šâ‚¬": "0", "Ã¢â€šÂ": "1", "Ã¢â€šâ€š": "2", "Ã¢â€šÆ’": "3", "Ã¢â€šâ€ž": "4",
  "Ã¢â€šâ€¦": "5", "Ã¢â€šâ€ ": "6", "Ã¢â€šâ€¡": "7", "Ã¢â€šË†": "8", "Ã¢â€šâ€°": "9",
  "Ã¢ÂÂ°": "0", "Ã‚Â¹": "1", "Ã‚Â²": "2", "Ã‚Â³": "3", "Ã¢ÂÂ´": "4",
  "Ã¢ÂÂµ": "5", "Ã¢ÂÂ¶": "6", "Ã¢ÂÂ·": "7", "Ã¢ÂÂ¸": "8", "Ã¢ÂÂ¹": "9"
};
function normalizeSearchLoose(value){
  const raw = String(value || "").toLowerCase();
  const cached = SEARCH_LOOSE_CACHE.get(raw);
  if(cached !== undefined) return cached;
  let text = raw;
  try{
    // Remove diacritics so users can type without accents.
    text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  }catch(_){
    text = raw;
  }
  // Treat indexed digits as normal digits: pOÃ¢â€šâ€š -> pO2.
  text = text.replace(/[Ã¢â€šâ‚¬Ã¢â€šÂÃ¢â€šâ€šÃ¢â€šÆ’Ã¢â€šâ€žÃ¢â€šâ€¦Ã¢â€šâ€ Ã¢â€šâ€¡Ã¢â€šË†Ã¢â€šâ€°Ã¢ÂÂ°Ã‚Â¹Ã‚Â²Ã‚Â³Ã¢ÂÂ´Ã¢ÂÂµÃ¢ÂÂ¶Ã¢ÂÂ·Ã¢ÂÂ¸Ã¢ÂÂ¹]/g, ch => INDEXED_DIGIT_MAP[ch] || ch);
  // Ignore punctuation and spacing differences: "D.S." vs "D. S." vs "DS".
  const compact = text.replace(/[^a-z0-9]+/g, "");
  if(SEARCH_LOOSE_CACHE.size > 50000) SEARCH_LOOSE_CACHE.clear();
  SEARCH_LOOSE_CACHE.set(raw, compact);
  return compact;
}

function matchAnyField(row, fields, query){
  for(const f of fields){
    if(includesQuery(row[f], query)) return true;
  }
  return false;
}

function getRowHeaders(row){
  const isIdHeader = (h)=> String(h || "").trim().toLowerCase() === "id";
  if(row && Array.isArray(row.__headers) && row.__headers.length){
    return row.__headers.filter(h => h && !isIdHeader(h));
  }
  return Object.keys(row || {}).filter(k => !k.startsWith("__") && !isIdHeader(k));
}

function matchAnyHeader(row, query){
  if(row && Array.isArray(row.__lcHeaders) && row.__lcHeaders.length){
    for(const value of row.__lcHeaders){
      if(includesQuery(value, query)) return true;
    }
    return false;
  }
  const headers = getRowHeaders(row);
  for(const h of headers){
    if(includesQuery(row[h], query)) return true;
  }
  return false;
}

function ensureUserSearchLowercaseCache(row){
  if(!row || typeof row !== "object") return null;
  if(!row.__lc || typeof row.__lc !== "object"){
    row.__lc = {};
  }
  for(const field of USER_LC_SEARCH_FIELDS){
    if(typeof row.__lc[field] !== "string"){
      row.__lc[field] = String(row[field] || "").toLowerCase();
    }
  }
  return row.__lc;
}

function formatHeaderLabel(header){
  const cleaned = String(header || "")
    .replace(/_/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if(!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

const DATASET_LABEL_TRANSLATION_KEYS = {
  anatomy: "dataset_anatomy",
  anatomy_questions: "study_anatomy_questions",
  diagnostic_methods: "dataset_diagnostic_methods",
  disease_and_symptoms: "disease_and_symptoms",
  lab_parameters: "laboratory_parameters",
  latin_abbreviations: "dataset_latin_abbreviations",
  latin_greek: "dataset_latin_greek",
  latin_remedies: "dataset_latin_remedies",
  latin_units: "dataset_latin_units",
  microorganisms: "microorganisms",
  muscles: "dataset_muscles",
  pharmacology: "pharmacology",
  manual_entry: "study_saved_terms",
  custom_cards: "study_custom_cards",
  physiology: "dataset_physiology",
  procedures: "dataset_procedures"
};

const FLASHCARDS_FIELD_TRANSLATION_KEYS = {
  name_en: "field_name_en",
  name_de: "field_name_de",
  name_sk: "field_name_sk",
  name_la: "field_name_la",
  name_gr: "field_name_gr",
  abbreviation: "latin_search_abbreviation",
  full_form: "latin_search_full_form",
  definition: "field_definition",
  notes: "latin_search_notes",
  region: "muscle_search_region",
  category: "category",
  origo: "muscle_search_origo",
  insercio: "muscle_search_insercio",
  innervation: "muscle_search_innervation",
  blood_supply: "muscle_search_blood_supply",
  movement_function: "field_movement_function",
  oina_summary: "field_oina_summary",
  name_en: "field_name_en",
  sample_type: "field_sample_type",
  physiological_role: "field_physiological_role",
  causes_of_increase: "field_causes_of_increase",
  causes_of_decrease: "field_causes_of_decrease",
  clinical_use: "field_clinical_use",
  system: "field_system",
  name_sk: "field_name_sk",
  drug_class: "field_drug_class",
  subclass: "field_subclass",
  mechanism_of_action: "field_mechanism_of_action",
  indications: "field_indications",
  contraindications: "field_contraindications",
  adverse_effects_common: "field_adverse_effects_common",
  adverse_effects_serious: "field_adverse_effects_serious",
  interactions_key: "field_interactions_key",
  pregnancy: "field_pregnancy",
  routes: "field_routes",
  onset: "field_onset",
  duration: "field_duration",
  unit_name: "field_unit_name",
  latin_grammar: "field_latin_grammar",
  definition_en: "field_definition_en",
  definition_de: "field_definition_de",
  definition_sk: "field_definition_sk",
  normal_range_units: "field_normal_range_units"
};

function localizeDatasetLabel(datasetKey, fallbackLabel = ""){
  const key = DATASET_LABEL_TRANSLATION_KEYS[String(datasetKey || "").trim()];
  const fallback = String(fallbackLabel || formatHeaderLabel(datasetKey));
  return key ? tOr(key, fallback) : fallback;
}

function localizeFlashcardsFieldLabel(fieldKey, fallbackLabel = ""){
  const normalized = String(fieldKey || "").trim();
  if(["abbreviation", "sample_type", "system", "physiological_role", "causes_of_increase", "causes_of_decrease", "clinical_use"].includes(normalized)){
    return labFieldLabel(normalized);
  }
  if(normalized === "name_en") return tOr("english_translation", String(fallbackLabel || "Name (EN)"));
  if(normalized === "name_de") return tOr("german_translation", String(fallbackLabel || "Name (DE)"));
  if(normalized === "name_sk") return tOr("slovak_translation", String(fallbackLabel || "Name (SK)"));
  if(normalized === "name_la") return tOr("latin_translation", String(fallbackLabel || "Name (LA)"));
  const tKey = FLASHCARDS_FIELD_TRANSLATION_KEYS[normalized];
  const fallback = String(fallbackLabel || formatHeaderLabel(normalized));
  return tKey ? tOr(tKey, fallback) : fallback;
}

const LATIN_HEADER_TRANSLATION_KEYS = {
  latin_term: 'latin_search_latin_term',
  latin_genitive: 'latin_search_latin_genitive',
  part_of_speech: 'latin_search_part_of_speech',
  gender: 'latin_search_gender',
  english_translation: 'english_translation',
  german_translation: 'german_translation',
  slovak_translation: 'slovak_translation',
  notes: 'latin_search_notes',
  latin_translation: 'latin_translation',
  greek_translation: 'latin_search_greek_translation',
  abbreviation: 'latin_search_abbreviation',
  full_form: 'latin_search_full_form',
  name: 'latin_search_name',
  english_description: 'latin_search_english_description',
  german_description: 'latin_search_german_description',
  slovak_description: 'latin_search_slovak_description',
  category: 'category',
  english_definition: 'latin_search_english_definition',
  german_definition: 'latin_search_german_definition',
  slovak_definition: 'latin_search_slovak_definition'
};

function getLatinHeaderLabel(header){
  const normalized = String(header || '').trim();
  const translationKey = LATIN_HEADER_TRANSLATION_KEYS[normalized];
  if(!translationKey) return formatHeaderLabel(normalized);
  return tOr(translationKey, formatHeaderLabel(normalized));
}

function renderBaseResult(row, preferredField){
  const headers = getRowHeaders(row);
  const preferred = preferredField && headers.includes(preferredField) && row[preferredField] ? preferredField : "";
  const titleField = preferred || headers.find(h => row[h]);
  const head = titleField ? String(row[titleField] || "").trim() : "";
  const datasetLabel = row.__datasetLabel ? `<div class="small" style="margin-top:4px">${escapeHTML(row.__datasetLabel)}</div>` : "";

  let kv = "";
  for(const h of headers){
    const v = String(row[h] || "").trim();
    if(!v) continue;
    kv += `<div class="k">${escapeHTML(formatHeaderLabel(h))}</div><div class="v">${escapeHTML(v)}</div>`;
  }

  return `<div class="result-head"><span class="result-badge term">Term</span></div><strong>${escapeHTML(head)}</strong>${datasetLabel}${kv ? `<div class="kv">${kv}</div>` : ""}`;
}

function renderSearchFallback(value){
  const text = String(value || "").trim();
  return text ? escapeHTML(text) : "&mdash;";
}

function renderPharmacologyResult(result){
  const row = result && result.row ? result.row : result;
  const englishName = String(row && (row.names?.english?.source_value || row.names?.english?.normalized || row.id) || "Unnamed drug");
  const slovakName = String(row && (row.names?.slovak?.verified_value || row.names?.slovak?.source_value) || "");
  const mechanism = String(row && (row.pharmacology?.summary || row.pharmacology?.mechanisms_of_action?.[0]?.description) || "");
  const indications = [
    ...((row && row.clinical_uses?.approved_indications) || []),
    ...((row && row.clinical_uses?.common_off_label_uses) || [])
  ].map(item => String(item && (item.indication || item) || "")).filter(Boolean).slice(0, 3);
  const classes = ((row && row.pharmacology?.therapeutic_class) || []).map(String).filter(Boolean);
  const profilePath = `${buildAppPathForRoute("pharmacology", { search: "" })}?drug=${encodeURIComponent(String(row && row.id || ""))}`;
  const detailRows = [
    ["Primary ATC code", row && row.atc?.primary_code],
    ["Therapeutic class", classes.join(", ")],
    ["Mechanism", mechanism],
    ["Main uses", indications.join(" · ")]
  ].filter(([, value])=> String(value || "").trim());
  const kv = detailRows.map(([label, value])=>{
    return `<div class="k">${escapeHTML(label)}</div><div class="v pharmacology-value">${escapeHTML(String(value || "").trim())}</div>`;
  }).join("");
  return `<div class="result-head"><span class="result-badge drug">Drug</span></div>
    <strong>${escapeHTML(englishName)}</strong>
    ${slovakName ? `<div class="small" style="margin-top:4px">${escapeHTML(slovakName)}</div>` : ""}
    <div class="kv">${kv}</div>
    <a class="button primary" href="${escapeHTML(profilePath)}">Open profile</a>`;
}

const LAB_UI_LABELS = {
  English: {
    menuButton: "Lab parameters",
    pageTitle: "Lab parameters",
    subtitle: "Hospital lab taxonomy",
    searchPlaceholder: "Search term or abbreviation (min 2 chars)",
    systemLabel: "System",
    allSystems: "All systems",
    tagsLabel: "Tags",
    clearFilters: "Clear filters",
    selectedTagsAria: "Selected tags",
    availableTagsAria: "Available tags",
    noSelectedTags: "No tag selected",
    noTags: "No tags available",
    noResults: "No matching results found.",
    back: "Back",
    andJoin: "AND",
    more: "more"
  },
  Deutsch: {
    menuButton: "Laborparameter",
    pageTitle: "Laborparameter",
    subtitle: "Krankenhaus-Labortaxonomie",
    searchPlaceholder: "Begriff oder AbkÃƒÂ¼rzung suchen (mind. 2 Zeichen)",
    systemLabel: "System",
    allSystems: "Alle Systeme",
    tagsLabel: "Tags",
    clearFilters: "Filter lÃƒÂ¶schen",
    selectedTagsAria: "AusgewÃƒÂ¤hlte Tags",
    availableTagsAria: "VerfÃƒÂ¼gbare Tags",
    noSelectedTags: "Kein Tag ausgewÃƒÂ¤hlt",
    noTags: "Keine Tags verfÃƒÂ¼gbar",
    noResults: "Keine passenden Ergebnisse gefunden.",
    back: "ZurÃƒÂ¼ck",
    andJoin: "UND",
    more: "mehr"
  },
  Slovensky: {
    menuButton: "Laboratorne parametre",
    pageTitle: "Laboratorne parametre",
    subtitle: "Nemocnicna laboratorna taxonomia",
    searchPlaceholder: "Hladat termin alebo skratku (min. 2 znaky)",
    systemLabel: "System",
    allSystems: "Vsetky systemy",
    tagsLabel: "Tagy",
    clearFilters: "Vycistit filtre",
    selectedTagsAria: "Vybrane tagy",
    availableTagsAria: "Dostupne tagy",
    noSelectedTags: "Nie je vybrany ziadny tag",
    noTags: "Nie su dostupne ziadne tagy",
    noResults: "Neboli najdene ziadne zhodne vysledky.",
    back: "Spat",
    andJoin: "A",
    more: "dalsie"
  }
};

const LAB_FIELD_LABELS = {
  id: { English: "ID", Deutsch: "ID", Slovensky: "ID" },
  english_term: { English: "English term", Deutsch: "Englischer Begriff", Slovensky: "Anglicky termin" },
  german_term: { English: "German term", Deutsch: "Deutscher Begriff", Slovensky: "Nemecky termin" },
  slovak_term: { English: "Slovak term", Deutsch: "Slowakischer Begriff", Slovensky: "Slovensky termin" },
  abbreviation: { English: "Abbreviation", Deutsch: "AbkÃƒÂ¼rzung", Slovensky: "Skratka" },
  analyte: { English: "Analyte", Deutsch: "Analyt", Slovensky: "Analyt" },
  system: { English: "System", Deutsch: "System", Slovensky: "System" },
  sample_type: { English: "Sample type", Deutsch: "Probentyp", Slovensky: "Typ vzorky" },
  normal_range: { English: "Normal range", Deutsch: "Referenzbereich", Slovensky: "Normalne rozmedzie" },
  units: { English: "Units", Deutsch: "Einheiten", Slovensky: "Jednotky" },
  physiological_role: { English: "Physiological role", Deutsch: "Physiologische Rolle", Slovensky: "Fyziologicka uloha" },
  causes_of_increase: { English: "Causes of increase", Deutsch: "Ursachen der Erhoehung", Slovensky: "Priciny zvysenia" },
  causes_of_decrease: { English: "Causes of decrease", Deutsch: "Ursachen der Erniedrigung", Slovensky: "Priciny znizenia" },
  clinical_use: { English: "Clinical use", Deutsch: "Klinische Nutzung", Slovensky: "Klinicke pouzitie" },
  notes: { English: "Notes", Deutsch: "Notizen", Slovensky: "Poznamky" },
  tags: { English: "Tags", Deutsch: "Tags", Slovensky: "Tagy" }
};

const LAB_SYSTEM_TRANSLATIONS = {
  Hematology: { Deutsch: "Haematologie", Slovensky: "Hematologia" },
  Inflammation: { Deutsch: "Entzuendung", Slovensky: "Zapal" },
  Renal: { Deutsch: "Niere", Slovensky: "Oblicky" },
  Electrolytes: { Deutsch: "Elektrolyte", Slovensky: "Elektrolyty" },
  "Acid-base": { Deutsch: "Saeure-Basen", Slovensky: "Acidobazicka rovnovaha" },
  Metabolism: { Deutsch: "Stoffwechsel", Slovensky: "Metabolizmus" },
  Liver: { Deutsch: "Leber", Slovensky: "Pecen" },
  "Liver/Muscle": { Deutsch: "Leber/Muskel", Slovensky: "Pecen/Svaly" },
  "Liver/Bone": { Deutsch: "Leber/Knochen", Slovensky: "Pecen/Kosti" },
  "Liver/Nutrition": { Deutsch: "Leber/Ernaehrung", Slovensky: "Pecen/Vyziva" },
  Coagulation: { Deutsch: "Gerinnung", Slovensky: "Koagulacia" },
  "Coagulation/Inflammation": { Deutsch: "Gerinnung/Entzuendung", Slovensky: "Koagulacia/Zapal" },
  Lipids: { Deutsch: "Lipide", Slovensky: "Lipidy" },
  Endocrine: { Deutsch: "Endokrinologie", Slovensky: "Endokrinologia" },
  Cardiac: { Deutsch: "Kardiologie", Slovensky: "Kardiologia" },
  "Tissue injury": { Deutsch: "Gewebeschaden", Slovensky: "Poskodenie tkaniva" },
  Muscle: { Deutsch: "Muskulatur", Slovensky: "Svaly" },
  Pancreas: { Deutsch: "Pankreas", Slovensky: "Pankreas" },
  Perfusion: { Deutsch: "Perfusion", Slovensky: "Perfuzia" },
  ABG: { Deutsch: "BGA", Slovensky: "ABR" },
  Urinalysis: { Deutsch: "Urinanalyse", Slovensky: "Vysetrenie mocu" },
  "Endocrine/Bone": { Deutsch: "Endokrinologie/Knochen", Slovensky: "Endokrinologia/Kosti" },
  ICU: { Deutsch: "Intensivstation", Slovensky: "JIS" },
  Oncology: { Deutsch: "Onkologie", Slovensky: "Onkologia" },
  Autoimmune: { Deutsch: "Autoimmun", Slovensky: "Autoimunitne" },
  Infectious: { Deutsch: "Infektiologie", Slovensky: "Infekcne" },
  Toxicology: { Deutsch: "Toxikologie", Slovensky: "Toxikologia" },
  Neurology: { Deutsch: "Neurologie", Slovensky: "Neurologia" },
  Transfusion: { Deutsch: "Transfusionsmedizin", Slovensky: "Transfuzia" },
  Uncategorized: { Deutsch: "Nicht kategorisiert", Slovensky: "Nezaradene" }
};

const LAB_RESULT_FIELD_ORDER = [
  "english_term", "german_term", "slovak_term", "abbreviation", "analyte",
  "sample_type", "normal_range", "units", "physiological_role", "causes_of_increase",
  "causes_of_decrease", "clinical_use", "notes"
];

function labLang(){
  return normalizeLanguage(state.language);
}

function labText(key){
  const lang = labLang();
  return repairMojibake((LAB_UI_LABELS[lang] && LAB_UI_LABELS[lang][key]) || LAB_UI_LABELS.English[key] || key);
}

function labFieldLabel(field){
  const lang = labLang();
  const translated = LAB_FIELD_LABELS[field] && LAB_FIELD_LABELS[field][lang];
  return translated || formatHeaderLabel(field);
}

function getLocalizedSystem(systemName){
  const lang = labLang();
  if(lang === "English") return systemName;
  const map = LAB_SYSTEM_TRANSLATIONS[systemName];
  if(!map) return systemName;
  return map[lang] || systemName;
}

function escapeHTML(value){
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function toFileSafeName(raw, fallback = "export"){
  const cleaned = String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "_")
    .replace(/[^\w\-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

function dateStampYmd(){
  return new Date().toISOString().slice(0, 10);
}

async function saveJsonToFile({ suggestedName, data }){
  const fileName = String(suggestedName || "data.json").trim() || "data.json";
  const text = JSON.stringify(data ?? null, null, 2);
  if(typeof window.showSaveFilePicker === "function"){
    const handle = await window.showSaveFilePicker({
      suggestedName: fileName,
      types: [{ description: "JSON", accept: { "application/json": [".json"] } }]
    });
    const writable = await handle.createWritable();
    await writable.write(text);
    await writable.close();
    return;
  }
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

async function loadJsonFromFile({ accept = ".json,.mdjlf_quiz.json,.mdjlf_deck.json" } = {}){
  return new Promise((resolve, reject)=>{
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.onchange = async ()=>{
      const file = input.files && input.files[0];
      if(!file){
        resolve(null);
        return;
      }
      try{
        const txt = await file.text();
        const parsed = JSON.parse(txt);
        resolve({ file, parsed });
      }catch(e){
        reject(new Error("Invalid JSON file."));
      }
    };
    input.click();
  });
}

function normalizeImportedQuizDoc(raw){
  const doc = raw && typeof raw === "object" ? raw : null;
  if(!doc) throw new Error("Quiz file is not a JSON object.");
  if(Number(doc.schemaVersion) !== 1 || String(doc.type || "") !== "quiz"){
    throw new Error("Unsupported quiz file format.");
  }
  const name = String(doc.name || "").trim();
  if(!name) throw new Error("Quiz name is required.");
  const selectedTermIds = Array.isArray(doc.selectedTermIds) ? doc.selectedTermIds.map(v => String(v || "").trim()).filter(Boolean) : [];
  const settings = doc.settings && typeof doc.settings === "object" ? doc.settings : {};
  const type = ["multiple_choice", "matching", "typing"].includes(String(settings.type || doc.typeHint || "")) ? String(settings.type || doc.typeHint) : "multiple_choice";
  let fieldQuery = doc.filters && typeof doc.filters === "object" && doc.filters.fieldQuery && typeof doc.filters.fieldQuery === "object"
    ? {
        domainKey: String(doc.filters.fieldQuery.domainKey || "").trim(),
        subdivision1: String(doc.filters.fieldQuery.subdivision1 || "").trim(),
        subdivision2: String(doc.filters.fieldQuery.subdivision2 || "").trim(),
        frontFieldKey: String(doc.filters.fieldQuery.frontFieldKey || "").trim(),
        backFieldKey: String(doc.filters.fieldQuery.backFieldKey || "").trim()
      }
    : null;
  if(!fieldQuery || !fieldQuery.domainKey){
    const parsedFrom = parseDomainFieldPairKey(settings.fromField || "");
    const parsedTo = parseDomainFieldPairKey(settings.toField || "");
    if(parsedFrom && parsedTo && parsedFrom.domainKey === parsedTo.domainKey){
      fieldQuery = {
        domainKey: parsedFrom.domainKey,
        subdivision1: "",
        subdivision2: "",
        frontFieldKey: parsedFrom.fieldKey,
        backFieldKey: parsedTo.fieldKey
      };
    }
  }
  const importedFilters = doc.filters && typeof doc.filters === "object" ? doc.filters : {};
  return {
    quizId: String(doc.id || genId("quiz:")),
    name,
    description: String(doc.description || "").trim(),
    type,
    fromField: String(settings.fromField || "english_translation"),
    toField: String(settings.toField || "latin_translation"),
    termIds: selectedTermIds,
    filters: {
      includeCategories: Array.isArray(importedFilters.includeCategories) ? importedFilters.includeCategories : [],
      excludeCategories: Array.isArray(importedFilters.excludeCategories) ? importedFilters.excludeCategories : [],
      onlyWithDefinitions: !!importedFilters.onlyWithDefinitions,
      fieldQuery: fieldQuery || {},
      sourcePreset: ["all", "starred", "wrong", "review"].includes(String(importedFilters.sourcePreset || "").trim().toLowerCase())
        ? String(importedFilters.sourcePreset).trim().toLowerCase()
        : "all",
      targetCount: Math.max(1, Math.min(200, Number(importedFilters.targetCount || selectedTermIds.length || 20) || 20)),
      shufflePool: !Object.prototype.hasOwnProperty.call(importedFilters, "shufflePool") ? true : !!importedFilters.shufflePool
    },
    createdAt: String(doc.createdAt || new Date().toISOString()),
    updatedAt: String(doc.updatedAt || new Date().toISOString())
  };
}

function normalizeImportedDeckDoc(raw){
  const doc = raw && typeof raw === "object" ? raw : null;
  if(!doc) throw new Error("Deck file is not a JSON object.");
  if(Number(doc.schemaVersion) !== 1 || String(doc.type || "") !== "deck"){
    throw new Error("Unsupported deck file format.");
  }
  const id = String(doc.id || "").trim();
  const name = String(doc.name || "").trim();
  if(!id || !name) throw new Error("Deck id and name are required.");
  const cards = Array.isArray(doc.cards) ? doc.cards : [];
  const normalizedCards = cards.map(row => {
    const rid = String(row && row.id || "").trim();
    const front = String(row && row.front || "").trim();
    const back = String(row && row.back || "").trim();
    if(!rid || !front || !back) return null;
    return {
      id: rid,
      frontText: front,
      backText: back,
      notes: String(row && row.notes || "").trim(),
      tags: Array.isArray(row && row.tags) ? row.tags.map(v => String(v || "").trim()).filter(Boolean) : [],
      createdAt: String(row && row.createdAt || new Date().toISOString()),
      updatedAt: String(row && row.updatedAt || new Date().toISOString())
    };
  }).filter(Boolean);
  return {
    id,
    name,
    createdAt: String(doc.createdAt || new Date().toISOString()),
    updatedAt: String(doc.updatedAt || new Date().toISOString()),
    cards: normalizedCards
  };
}

function getLabRows(){
  return medicalTerms.filter(r => r && r.__dataset === LAB_DATASET_KEY);
}

function buildLabFilterCatalog(rows){
  void rows;
  const availableTags = ALLOWED_TAGS.slice().sort();
  const tags = availableTags.map(label => ({
    key: label.toLowerCase(),
    label
  }));
  return { tags };
}

function getLabTermTitleField(){
  const lang = labLang();
  if(lang === "Deutsch") return "german_term";
  if(lang === "Slovensky") return "slovak_term";
  return "english_term";
}

function labSearchMatch(row, query){
  if(!query) return true;
  return (
    includesQuery(row.english_term, query) ||
    includesQuery(row.german_term, query) ||
    includesQuery(row.slovak_term, query) ||
    includesQuery(row.abbreviation, query)
  );
}

function labFilterMatch(row){
  const labState = state.labParameters;
  if(labState.selectedTagKeys.size === 0) return true;
  if(LAB_TAG_FILTER_MODE === "OR"){
    return [...labState.selectedTagKeys].some(key => row.__labTagKeySet.has(key));
  }
  return [...labState.selectedTagKeys].every(key => row.__labTagKeySet.has(key));
}

function renderLabTagChips(tags){
  const availableWrap = document.getElementById("lab-parameters-tags-available");
  if(!availableWrap) return;
  const selected = state.labParameters.selectedTagKeys;
  availableWrap.setAttribute("aria-label", tOr("lab_available_tags", labText("availableTagsAria")));

  if(tags.length === 0){
    availableWrap.innerHTML = `<span class="lab-chip lab-chip-muted">${escapeHTML(labText("noTags"))}</span>`;
  } else {
    availableWrap.innerHTML = tags.map(tag => `
      <button type="button" class="lab-chip${selected.has(tag.key) ? " is-active" : ""}" data-tag-key="${escapeHTML(tag.key)}">${escapeHTML(tag.label)}</button>
    `).join("");
  }
}

function renderLabResults(rows){
  const resultsDiv = document.getElementById("lab-parameters-results");
  if(!resultsDiv) return;
  if(rows.length === 0){
    resultsDiv.textContent = tOr("No matching results found.", labText("noResults"));
    return;
  }
  const titleField = getLabTermTitleField();
  const languageTermFields = new Set(["english_term", "german_term", "slovak_term"]);
  resultsDiv.innerHTML = rows.map(row => {
    const title = String(row[titleField] || row.english_term || row.german_term || row.slovak_term || "").trim();
    const abbr = String(row.abbreviation || "").trim();
    const systemLabel = getLocalizedSystem(row.__labSystem || LAB_DEFAULT_SYSTEM);
    const allTags = Array.isArray(row.__labTags) ? row.__labTags : [];
    const visibleTags = allTags.filter(tag => String(tag || "").trim().toLowerCase() !== String(systemLabel || "").trim().toLowerCase());
    const shownTags = visibleTags.slice(0, LAB_VISIBLE_TAGS_ON_CARD);
    const hiddenTagCount = Math.max(0, visibleTags.length - shownTags.length);
    const topChips = [
      `<span class="lab-chip lab-chip-muted">${escapeHTML(systemLabel)}</span>`,
      ...shownTags.map(tag => `<span class="lab-chip lab-chip-muted">${escapeHTML(tag)}</span>`),
      hiddenTagCount > 0 ? `<span class="lab-chip lab-chip-muted">+${hiddenTagCount} ${escapeHTML(labText("more"))}</span>` : ""
    ].filter(Boolean).join("");

    const kv = LAB_RESULT_FIELD_ORDER
      .filter(field => field !== titleField && !languageTermFields.has(field))
      .map(field => ({ field, value: String(row[field] || "").trim() }))
      .filter(entry => !!entry.value)
      .map(entry => `<div class="k">${escapeHTML(labFieldLabel(entry.field))}</div><div class="v">${escapeHTML(entry.value)}</div>`)
      .join("");

    return `
      <div class="result">
        <div class="lab-result-head">
          <div>
            <div class="lab-result-name">${escapeHTML(title || "-")}</div>
            ${abbr ? `<div class="lab-result-abbr">${escapeHTML(labFieldLabel("abbreviation"))}: ${escapeHTML(abbr)}</div>` : ""}
          </div>
          <div class="lab-result-chips">${topChips}</div>
        </div>
        ${kv ? `<div class="kv">${kv}</div>` : ""}
      </div>
    `;
  }).join("");
}

function getFilteredLabRows(){
  const rows = getLabRows();
  const query = state.labParameters.query.trim().toLowerCase();
  return rows.filter(row => labSearchMatch(row, query) && labFilterMatch(row));
}

function refreshLabParametersUI(){
  const root = document.getElementById("screen-lab-parameters");
  if(!root) return;
  const rows = getLabRows();
  const catalog = buildLabFilterCatalog(rows);
  state.labParameters.selectedTagKeys = new Set(
    [...state.labParameters.selectedTagKeys].filter(key => catalog.tags.some(tag => tag.key === key))
  );
  renderLabStaticText();
  const clearBtn = document.getElementById("lab-parameters-clear-filters");
  if(clearBtn){
    const hasFilter = state.labParameters.selectedTagKeys.size > 0;
    clearBtn.disabled = !hasFilter;
  }
  renderLabTagChips(catalog.tags);
  renderLabResults(getFilteredLabRows());
}

function renderLabStaticText(){
  const map = {
    "lab-parameters-title": ["laboratory_parameters", "pageTitle"],
    "lab-tags-filter-label": ["tags", "tagsLabel"],
    "lab-parameters-clear-filters": ["clear_filters", "clearFilters"],
    "lab-parameters-back": ["back", "back"]
  };
  const launcher = document.getElementById("to-lab-parameters");
  if(launcher){
    const label = launcher.querySelector(".home-tool-label, strong, .menu-label");
    if(label) label.textContent = tOr("laboratory_short", "Laboratory");
  }
  for(const [id, [translationKey, fallbackKey]] of Object.entries(map)){
    const el = document.getElementById(id);
    if(!el) continue;
    el.textContent = tOr(translationKey, labText(fallbackKey));
  }
  const searchInput = document.getElementById("lab-parameters-search-input");
  if(searchInput){
    searchInput.placeholder = tOr("lab_search_placeholder", labText("searchPlaceholder"));
    if(searchInput.value !== state.labParameters.query){
      searchInput.value = state.labParameters.query;
    }
  }
}

function handleLabSearchInput(){
  const input = document.getElementById("lab-parameters-search-input");
  state.labParameters.query = String(input && input.value || "");
  clearTimeout(state.labParameters.debounceTimer);
  state.labParameters.debounceTimer = setTimeout(()=>{
    refreshLabParametersUI();
  }, LAB_SEARCH_DEBOUNCE_MS);
}

function toggleLabTag(tagKey){
  if(!tagKey) return;
  const selected = state.labParameters.selectedTagKeys;
  if(selected.has(tagKey)) selected.delete(tagKey);
  else selected.add(tagKey);
  refreshLabParametersUI();
}

function clearLabFilters(){
  state.labParameters.selectedTagKeys.clear();
  refreshLabParametersUI();
}

function mapUserFieldFromBase(baseField){
  return USER_FIELD_MAP[baseField] || baseField;
}

async function setLanguage(lang){
  const canonical = normalizeLanguage(lang);
  state.language = canonical;
  document.documentElement.lang = canonical === "Slovensky" ? "sk" : canonical === "Deutsch" ? "de" : "en";
  localStorage.setItem('app_language', canonical);
  if(isProfileSessionActive()){
    userProfile.settings.app_language = canonical;
    markProfileDirty();
  }

  const sel = document.getElementById('language');
  if(sel) sel.value = canonical;

  if(!translations || Object.keys(translations).length === 0){
    try{ await loadTranslations(); }catch(e){}
  }

  applyTranslationsToDom();
  applyAnamnesisTranslationsToDom();
  updateAnamnesisMobileHeader(getActiveAnamnesisPatientRecord());
  renderBiophysicsTfShortcutSummary();
  renderBiophysicsTfKeybindInputs();

  const si = document.getElementById('search-input');
  if(si && si.value && si.value.trim().length >= 2){
    si.dispatchEvent(new Event('input', { bubbles:true }));
  }

  refreshMuscleTrainingUI();
  refreshLatinTerminologyUI();
  refreshLabParametersUI();
  await renderEntryCategoryFields();
  renderQuizGeneratorUi();
  renderQuizBuilderDomainUi();
  if(flashcardsV2State.loaded) refreshFlashcardsBuilderUI();
  if(latinCourseState.loaded) renderLatinCourseUI();
}

function t(key){
  const lang = state.language;
  if(translations[lang] && translations[lang][key]) return repairMojibake(translations[lang][key]);
  if(translations['English'] && translations['English'][key]) return repairMojibake(translations['English'][key]);
  missingTranslationTracker.report(key, lang);
  return key;
}

function tOr(key, fallback){
  const value = t(key);
  return value === key ? repairMojibake(fallback) : repairMojibake(value);
}

function applyTranslationsToDom(){
  document.title = tOr("app_title", document.title || "Medical Dictionary");
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const k = el.getAttribute('data-i18n');
    if(!el.dataset.baseText) el.dataset.baseText = el.textContent || "";
    el.textContent = tOr(k, el.dataset.baseText || k);
  });
  document.querySelectorAll('[data-i18n-placeholder]').forEach(el => {
    const k = el.getAttribute('data-i18n-placeholder');
    if(!el.dataset.basePlaceholder) el.dataset.basePlaceholder = el.getAttribute('placeholder') || "";
    el.placeholder = tOr(k, el.dataset.basePlaceholder || k);
  });
  document.querySelectorAll('[data-i18n-aria-label]').forEach(el => {
    const k = el.getAttribute('data-i18n-aria-label');
    const fallback = el.getAttribute('aria-label') || "";
    el.setAttribute('aria-label', tOr(k, fallback || k));
  });
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const k = el.getAttribute('data-i18n-title');
    const fallback = el.getAttribute('title') || "";
    el.setAttribute('title', tOr(k, fallback || k));
  });
  refreshFieldOverflowUX(document);
}

// --- Muscle training helpers ---
const MUSCLE_HIDDEN = "****";
const MUSCLE_SEARCH_FIELD_KEY = "muscle_search_field";
const LATIN_HIDDEN = "****";
const LATIN_DATASET_KEY = "latin";
const LATIN_SEARCH_POS_KEY = "latin_search_pos";
const LATIN_SEARCH_FIELD_KEY = "latin_search_field";
const ANAMNESIS_STORAGE_KEY = "anamnesis_form_v1";
const ANAMNESIS_PSYCHIATRY_STORAGE_KEY = "anamnesis_psychiatry_form_v1";
const ANAMNESIS_PATIENTS_STORAGE_KEY = "anamnesis_patient_records_v1";
const ANAMNESIS_ACTIVE_PATIENT_KEY = "anamnesis_active_patient_id_v1";
const ANAMNESIS_LAYOUT_MODE_KEY = "anamnesis_layout_mode_v1";
const ANAMNESIS_INPUT_MODE_KEY = "anamnesis_input_mode_v1";
const TEXT_SIZE_KEY = "text_size";
const NAV_SESSION_KEY = "nav/last_screen_session";
const TEXT_SIZES = [13,14,15,16,17,18,19];
const PHONE_TEXT_SIZE_STEP = 1;
let muscleQuizPool = [];
let muscleQuizCurrent = null;
let muscleQuizRevealed = false;
let muscleQuizSelectedRegions = new Set();
let muscleQuizSelectedCategories = new Set();
let anatomySelectedMajorRegions = new Set();
let anatomySelectedSubregions = new Set();
let anatomySelectedStructureGroups = new Set();
let muscleQuizPersistentFields = new Set();
let muscleQuizTempFields = new Set();
let latinQuizPool = [];
let latinQuizCurrent = null;
let latinQuizRevealed = false;
let latinQuizSelectedUnits = new Set();
let latinQuizPersistentFields = new Set();
let latinQuizTempFields = new Set();
let latinSearchSelectedUnits = new Set();
let latinSearchUnitsInitialized = false;
const LATIN_COURSE_PROGRESS_PREFIX = "latin_course_progress_v1:";
const LATIN_COURSE_DEFINITIONS = [
  {
    id: "latin-english",
    title: "Latin - English",
    subtitle: "Medical Latin vocabulary and forms trained against English meanings.",
    target: "english",
    targetLabel: "English",
    targetPreposition: "in English"
  },
  {
    id: "latin-slovak",
    title: "Latinčina - Slovenčina",
    subtitle: "Medicinska latincina precvicovana v slovencine.",
    target: "slovak",
    targetLabel: "Slovenčina",
    targetPreposition: "po slovensky"
  }
];
LATIN_COURSE_DEFINITIONS[1].title = "Latin\u010dina - Sloven\u010dina";
LATIN_COURSE_DEFINITIONS[1].subtitle = "Medic\u00ednska latin\u010dina precvi\u010dovan\u00e1 v sloven\u010dine.";
LATIN_COURSE_DEFINITIONS[1].targetLabel = "Sloven\u010dina";
let latinCourseState = {
  loaded: false,
  loadPromise: null,
  lessons: [],
  activeCourseId: "",
  activeLessonId: "",
  activeExerciseIndex: 0,
  checked: false,
  correctInSession: 0,
  attemptedInSession: 0,
  unitOneTerms: [],
  courseTables: {},
  selectedDragToken: "",
  studyCardPartOfSpeechFilter: "all",
  studyCardColoringEnabled: false,
  studyCardColorIntensity: 2
};
let activeAnamnesisTab = "internal";
let anamnesisLayoutMode = "auto";
let anamnesisInputMode = "keyboard";
let anamnesisPatientRecords = [];
let activeAnamnesisPatientId = "";
let anamnesisSyncLock = false;
let anamnesisRegistryInitialized = false;
const MUSCLE_REGION_ORDER = [
  'muscles of the head',
  'muscles of the middle ear',
  'middle ear muscles',
  'muscles of the tongue',
  'muscles of the neck',
  'muscles of the larynx',
  'muscles of the pharynx',
  'muscles of the soft palate',
  'muscles of the thorax',
  'muscles of the back',
  'muscles of the abdominal wall',
  'muscles of the pelvic floor',
  'pelvic floor muscles',
  'perineal muscles',
  'muscles of the upper limb',
  'muscles of the lower limb'
];
const MUSCLE_REGION_ORDER_INDEX = new Map(
  MUSCLE_REGION_ORDER.map((name, idx) => [name, idx])
);

function normalizeMuscleRegionName(value){
  return String(value || '').trim().toLowerCase();
}

function compareMuscleRegionKeys(a, b){
  const aNormalized = normalizeMuscleRegionName(a);
  const bNormalized = normalizeMuscleRegionName(b);
  const aOrder = MUSCLE_REGION_ORDER_INDEX.get(aNormalized);
  const bOrder = MUSCLE_REGION_ORDER_INDEX.get(bNormalized);
  const aHasOrder = typeof aOrder === 'number';
  const bHasOrder = typeof bOrder === 'number';
  if(aHasOrder && bHasOrder) return aOrder - bOrder;
  if(aHasOrder) return -1;
  if(bHasOrder) return 1;
  return a.localeCompare(b);
}

function getMuscleRegionField(){
  const lang = normalizeLanguage(state.language);
  if(lang === 'Deutsch') return 'muscle_region_ge';
  if(lang === 'Slovensky') return 'muscle_region_sk';
  return 'muscle_region_en';
}

function getMuscleCategoryField(){
  const lang = normalizeLanguage(state.language);
  if(lang === 'Deutsch') return 'muscle_category_ge';
  if(lang === 'Slovensky') return 'muscle_category_sk';
  return 'muscle_category_en';
}

function getMuscleRegionKey(row){
  return (row.muscle_region_en || row.muscle_region_sk || row.muscle_region_ge || '').trim();
}

function getMuscleCategoryKey(row){
  return (row.muscle_category_en || row.muscle_category_sk || row.muscle_category_ge || '').trim();
}

function getMuscleRegionLabel(row){
  const field = getMuscleRegionField();
  return (row[field] || row.muscle_region_en || row.muscle_region_sk || row.muscle_region_ge || '').trim();
}

function getMuscleCategoryLabel(row){
  const field = getMuscleCategoryField();
  return (row[field] || row.muscle_category_en || row.muscle_category_sk || row.muscle_category_ge || '').trim();
}

function getMuscleMovementFunction(row){
  return (row.movement_function || row.type_of_movement || '').trim();
}

function escapeRegExp(value){
  return String(value || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function appendHighlightedText(container, value, query){
  const text = String(value || '');
  const q = String(query || '').trim();
  if(!q){
    container.textContent = text;
    return;
  }
  const regex = new RegExp(`(${escapeRegExp(q)})`, 'ig');
  const parts = text.split(regex);
  for(const part of parts){
    if(!part) continue;
    if(part.toLowerCase() === q.toLowerCase()){
      const mark = document.createElement('mark');
      mark.className = 'muscle-search-highlight';
      mark.textContent = part;
      container.appendChild(mark);
    } else {
      container.appendChild(document.createTextNode(part));
    }
  }
}

function addMuscleField(container, label, value, key, showToggles, highlightQuery){
  const row = document.createElement('div');
  row.className = 'muscle-field';

  if(showToggles){
    const leftWrap = document.createElement('label');
    leftWrap.className = 'muscle-field-toggle';
    const leftCb = document.createElement('input');
    leftCb.type = 'checkbox';
    leftCb.checked = muscleQuizPersistentFields.has(key);
    leftCb.addEventListener('change', ()=>{
      if(leftCb.checked) muscleQuizPersistentFields.add(key);
      else muscleQuizPersistentFields.delete(key);
      renderMuscleQuizFields();
    });
    leftWrap.appendChild(leftCb);
    row.appendChild(leftWrap);
  }

  const l = document.createElement('div');
  l.className = 'muscle-field-label';
  l.textContent = label;
  const v = document.createElement('div');
  v.className = 'muscle-field-value';
  appendHighlightedText(v, value || '-', highlightQuery);
  row.appendChild(l);
  row.appendChild(v);

  if(showToggles && key && value === MUSCLE_HIDDEN){
    const coverBtn = document.createElement('button');
    coverBtn.type = 'button';
    coverBtn.className = 'muscle-field-cover';
    coverBtn.textContent = tOr('reveal', 'Reveal');
    coverBtn.addEventListener('click', ()=>{
      muscleQuizTempFields.add(key);
      renderMuscleQuizFields();
    });
    v.appendChild(coverBtn);
  }

  container.appendChild(row);
}

function getAnatomyDatasetMode(){
  // Anatomy is intentionally presented as one unified browser. The implementation
  // merges the structured anatomy package with the dedicated muscle dataset.
  return 'anatomy';
}

function getAnatomyTermsForScreen(){
  return anatomyTerms.slice();
}

function populateAnatomySearchFieldOptions(){
  const fieldSel = document.getElementById('muscle-search-field');
  if(!fieldSel) return;
  const previous = fieldSel.value || 'any';
  const options = [
    ['any', tOr('any', 'Any')],
    ['name', tOr('anatomy_name', 'Name')],
    ['region', tOr('muscle_search_region', 'Region')],
    ['system', tOr('field_system', 'System')],
    ['details', tOr('anatomy_details', 'Details')]
  ];
  fieldSel.innerHTML = options.map(([value, label]) => `<option value="${escapeHTML(value)}">${escapeHTML(label)}</option>`).join('');
  fieldSel.disabled = false;
  if(options.some(([value]) => value === previous)) fieldSel.value = previous;
}

function syncAnatomySearchPlaceholder(){
  const input = document.getElementById('muscle-search-input');
  if(input) input.placeholder = tOr('anatomy_unified_search_placeholder', 'Search muscles, bones, nerves, vessels and other structures');
}

function syncAnatomyDatasetCopy(){
  const selectionCopy = document.getElementById('anatomy-selection-copy');
  const filterTitle = document.getElementById('anatomy-filter-title');
  const searchCopy = document.getElementById('anatomy-search-copy');
  if(selectionCopy) selectionCopy.textContent = tOr('anatomy_unified_selection_copy', 'Choose a region, then a part of the region, then a structure type. Only relevant options are shown.');
  if(filterTitle) filterTitle.textContent = tOr('anatomy_structure_filters', 'Anatomy classification');
  if(searchCopy) searchCopy.textContent = tOr('anatomy_unified_search_copy', 'Search names, regions, systems, OINA fields, relationships and structured notes.');
}

function humanizeClinicalCategory(value){
  return String(value || '')
    .trim()
    .replace(/_/g, ' ')
    .replace(/\b\w/g, char => char.toUpperCase());
}

function appendClinicalCorrelationList(container, label, items, className = ''){
  const values = (Array.isArray(items) ? items : [items]).map(v => String(v || '').trim()).filter(Boolean);
  if(values.length === 0) return;
  const section = document.createElement('section');
  section.className = `clinical-correlation-section ${className}`.trim();
  const heading = document.createElement('h4');
  heading.textContent = label;
  section.appendChild(heading);
  const list = document.createElement('ul');
  values.forEach(value => {
    const li = document.createElement('li');
    li.textContent = value;
    list.appendChild(li);
  });
  section.appendChild(list);
  container.appendChild(section);
}

function renderClinicalCorrelationSearchResults(rawQuery, results){
  const container = document.getElementById('muscle-search-results');
  if(!container) return;
  container.innerHTML = '';
  const categoryFiltered = clinicalCorrelationSelectedCategories.size > 0
    ? results.filter(result => clinicalCorrelationSelectedCategories.has(String(result.record?.category || '')))
    : results;

  if(categoryFiltered.length === 0){
    const empty = document.createElement('div');
    empty.className = 'clinical-correlation-empty';
    const title = document.createElement('strong');
    title.textContent = tOr('clinical_no_results', 'No safe clinical-correlation match was found. Try another anatomical clue or spelling.');
    empty.appendChild(title);
    container.appendChild(empty);
    return;
  }

  if(categoryFiltered[0]?.ambiguous){
    const warning = document.createElement('div');
    warning.className = 'clinical-correlation-ambiguity';
    warning.textContent = tOr('clinical_ambiguous_results', 'Several close matches were found. Review the ranked suggestions instead of relying on a single direct answer.');
    container.appendChild(warning);
  }

  categoryFiltered.forEach((result, index) => {
    const formatted = formatClinicalCorrelationAnswer(result);
    const record = result.record || {};
    if(!formatted) return;
    const card = document.createElement('article');
    card.className = 'clinical-correlation-result';

    const head = document.createElement('div');
    head.className = 'clinical-correlation-head';
    const titleWrap = document.createElement('div');
    const eyebrow = document.createElement('div');
    eyebrow.className = 'clinical-correlation-eyebrow';
    eyebrow.textContent = humanizeClinicalCategory(record.category);
    const title = document.createElement('h3');
    title.textContent = formatted.title;
    titleWrap.appendChild(eyebrow);
    titleWrap.appendChild(title);
    head.appendChild(titleWrap);

    const badges = document.createElement('div');
    badges.className = 'clinical-correlation-badges';
    const confidence = document.createElement('span');
    confidence.className = 'clinical-correlation-badge';
    confidence.textContent = `${tOr('confidence', 'Confidence')}: ${Math.max(0, Math.min(100, Number(result.score || 0)))}%`;
    badges.appendChild(confidence);
    const answerMode = document.createElement('span');
    const direct = result.directAnswerAllowed && !result.ambiguous;
    answerMode.className = `clinical-correlation-badge ${direct ? 'is-direct' : 'is-suggestion'}`;
    answerMode.textContent = direct ? tOr('clinical_direct_answer', 'Direct answer') : tOr('clinical_suggestion', 'Suggestion');
    badges.appendChild(answerMode);
    head.appendChild(badges);
    card.appendChild(head);

    const answer = document.createElement('p');
    answer.className = 'clinical-correlation-answer';
    answer.textContent = formatted.answer || '';
    card.appendChild(answer);

    appendClinicalCorrelationList(card, tOr('clinical_relevance', 'Clinical relevance'), formatted.clinicalRelevance, 'is-clinical');
    appendClinicalCorrelationList(card, tOr('exam_traps', 'Exam traps'), formatted.examTraps, 'is-trap');

    const footer = document.createElement('div');
    footer.className = 'clinical-correlation-footer';
    const matched = document.createElement('span');
    const matchedFields = (formatted.matchedFields || []).filter(field => field !== 'safety_penalty');
    matched.textContent = `${tOr('matched_in', 'Matched in')}: ${matchedFields.join(', ') || 'record'}`;
    footer.appendChild(matched);
    const review = document.createElement('span');
    review.className = 'clinical-correlation-review';
    review.textContent = tOr('clinical_seed_review', 'Seed record – review recommended');
    footer.appendChild(review);
    card.appendChild(footer);
    container.appendChild(card);
  });
}

function appendAnatomyListSection(container, label, values, className = ''){
  const listValues = arrayValue(values).map(value => String(value || '').trim()).filter(Boolean);
  if(!listValues.length) return;
  const section = document.createElement('section');
  section.className = `anatomy-structure-section ${className}`.trim();
  const title = document.createElement('h4');
  title.textContent = label;
  section.appendChild(title);
  const ul = document.createElement('ul');
  listValues.forEach(value => { const li = document.createElement('li'); li.textContent = value; ul.appendChild(li); });
  section.appendChild(ul);
  container.appendChild(section);
}

function appendAnatomyDetails(container, details){
  if(!details || typeof details !== 'object' || Array.isArray(details) || !Object.keys(details).length) return;
  const section = document.createElement('section');
  section.className = 'anatomy-structure-section';
  const title = document.createElement('h4');
  title.textContent = tOr('anatomy_details', 'Details');
  section.appendChild(title);
  const grid = document.createElement('div');
  grid.className = 'anatomy-structure-detail-grid';

  const addRow = (key, value)=>{
    let rendered = '';
    if(Array.isArray(value)) rendered = value.map(item=>String(item || '').trim()).filter(Boolean).join('; ');
    else if(value && typeof value === 'object') rendered = Object.entries(value).map(([k,v])=>`${formatHeaderLabel(k)}: ${Array.isArray(v) ? v.join('; ') : String(v ?? '')}`).filter(Boolean).join(' | ');
    else rendered = String(value || '').trim();
    if(!rendered) return;
    const k = document.createElement('div'); k.className = 'k'; k.textContent = formatHeaderLabel(key);
    const v = document.createElement('div'); v.className = 'v'; v.textContent = rendered;
    grid.appendChild(k); grid.appendChild(v);
  };

  const muscle = details.muscle && typeof details.muscle === 'object' ? details.muscle : null;
  if(muscle){
    const classifications = arrayValue(muscle.classifications).map(item=>{
      const region = item?.region?.en || '';
      const category = item?.category?.en || '';
      return [region, category].filter(Boolean).join(' / ');
    }).filter(Boolean);
    addRow('classification', classifications);
    addRow('parts', muscle.parts);
    addRow('origin', muscle.origin);
    addRow('insertion', muscle.insertion);
    addRow('innervation', muscle.innervation);
    addRow('blood_supply', muscle.blood_supply);
    addRow('actions', muscle.actions);
  }
  Object.entries(details).filter(([key])=>key !== 'muscle').forEach(([key,value])=>addRow(key,value));
  if(grid.childElementCount){ section.appendChild(grid); container.appendChild(section); }
}

function openRelatedAnatomyStructure(record){
  const input = document.getElementById('muscle-search-input');
  if(!input || !record) return;
  input.value = getStructureTerm(record, 'en') || getStructureTerm(record, 'la') || String(record.id || '');
  renderMuscleSearchResults();
  input.focus({ preventScroll: true });
}

function renderAnatomyStructureCard(hit, highlightQuery){
  const record = hit?.record || hit?.__structure || hit;
  if(!record) return null;
  const card = document.createElement('article');
  card.className = 'anatomy-structure-result';
  const head = document.createElement('div');
  head.className = 'anatomy-structure-head';
  const titleWrap = document.createElement('div');
  const eyebrow = document.createElement('div');
  eyebrow.className = 'anatomy-structure-eyebrow';
  eyebrow.textContent = humanizeClinicalCategory(record.type || 'structure');
  const title = document.createElement('h3');
  appendHighlightedText(title, getStructureTerm(record, 'en') || getStructureTerm(record, 'la') || record.id, highlightQuery);
  titleWrap.appendChild(eyebrow); titleWrap.appendChild(title);
  const latin = getStructureTerm(record, 'la');
  if(latin){ const subtitle = document.createElement('div'); subtitle.className='anatomy-structure-latin'; subtitle.textContent=latin; titleWrap.appendChild(subtitle); }
  head.appendChild(titleWrap);
  const badges = document.createElement('div'); badges.className='anatomy-structure-badges';
  [...(record.system || []), ...(record.region || [])].filter(Boolean).slice(0,4).forEach(value=>{
    const badge=document.createElement('span'); badge.className='anatomy-structure-badge'; badge.textContent=humanizeClinicalCategory(value); badges.appendChild(badge);
  });
  head.appendChild(badges); card.appendChild(head);

  const review=document.createElement('div'); review.className='anatomy-structure-review'; review.textContent=tOr('anatomy_seed_review','Seed anatomy record – review recommended'); card.appendChild(review);

  const names=document.createElement('div'); names.className='anatomy-structure-names';
  [['English',getStructureTerm(record,'en')],['Latin',getStructureTerm(record,'la')],['German',getStructureTerm(record,'de')]].forEach(([label,value])=>{
    if(!value) return; const row=document.createElement('div'); row.className='anatomy-structure-name-row'; const l=document.createElement('strong'); l.textContent=label; const v=document.createElement('span'); v.textContent=value; row.append(l,v); names.appendChild(row);
  });
  if(names.childElementCount) card.appendChild(names);
  appendAnatomyListSection(card, tOr('anatomy_synonyms','Synonyms'), getStructureAliases(record));
  appendAnatomyListSection(card, tOr('anatomy_key_features','Key features'), record.key_features, 'is-key');
  appendAnatomyDetails(card, record.details);
  appendAnatomyListSection(card, tOr('clinical_relevance','Clinical relevance'), record.clinical_notes, 'is-clinical');

  const relations=getStructureRelations(record.id, anatomyStructureIndex);
  if(relations.length){
    const section=document.createElement('section'); section.className='anatomy-structure-section';
    const h=document.createElement('h4'); h.textContent=tOr('anatomy_relationships','Relationships'); section.appendChild(h);
    const wrap=document.createElement('div'); wrap.className='anatomy-relationship-list';
    relations.slice(0,16).forEach(rel=>{
      const btn=document.createElement('button'); btn.type='button'; btn.className='anatomy-relationship-chip';
      const otherName=getStructureTerm(rel.other,'en') || getStructureTerm(rel.other,'la') || rel.otherId;
      const arrow=rel.direction==='out'?'→':'←';
      btn.textContent=`${humanizeClinicalCategory(rel.relation_type)} ${arrow} ${otherName}`;
      if(rel.other) btn.addEventListener('click',()=>openRelatedAnatomyStructure(rel.other)); else btn.disabled=true;
      wrap.appendChild(btn);
    });
    section.appendChild(wrap); card.appendChild(section);
  }

  appendAnatomyListSection(card, tOr('anatomy_oral_prompts','Oral exam prompts'), record.learning?.oral_exam_prompts, 'is-oral');
  appendAnatomyListSection(card, tOr('anatomy_common_confusions','Common confusions'), record.learning?.common_confusions, 'is-trap');

  const rubrics=anatomyStructureOralRubrics.filter(r=>String(r.concept_id||'')===String(record.id||''));
  rubrics.forEach(rubric=>{
    appendAnatomyListSection(card, rubric.title || tOr('anatomy_oral_rubric','Oral exam rubric'), rubric.must_include, 'is-oral');
    appendAnatomyListSection(card, tOr('anatomy_critical_misses','Critical misses'), rubric.critical_misses, 'is-trap');
  });

  const graphQuestions=anatomyStructureGeneratedQuestionBank.filter(q=>q.origin === 'anatomy_graph' && q.quiz_eligible === true && (q.concept_ids||[]).includes(record.id));
  if(graphQuestions.length){
    const section=document.createElement('section'); section.className='anatomy-structure-section';
    const h=document.createElement('h4'); h.textContent=tOr('anatomy_graph_questions','Graph-generated review questions'); section.appendChild(h);
    graphQuestions.slice(0,4).forEach(question=>{
      const details=document.createElement('details'); details.className='anatomy-seed-question';
      const summary=document.createElement('summary'); summary.textContent=question.prompt; details.appendChild(summary);
      const answer=document.createElement('p');
      const latinAnswer=String(question.correct_answer_latin||'').trim();
      answer.innerHTML=`<strong>${escapeHTML(tOr('answer','Answer'))}:</strong> ${escapeHTML(question.correct_answer||'')}${latinAnswer && latinAnswer !== question.correct_answer ? ` <span class=\"muted\">(${escapeHTML(latinAnswer)})</span>` : ''}`;
      details.appendChild(answer);
      if(question.explanation){ const explanation=document.createElement('p'); explanation.textContent=question.explanation; details.appendChild(explanation); }
      const provenance=document.createElement('div'); provenance.className='muted'; provenance.textContent=`${question.relation_type || 'relation'} · ${question.evidence_status || 'review pending'}`; details.appendChild(provenance);
      section.appendChild(details);
    });
    card.appendChild(section);
  }

  const questions=anatomyStructureQuestionBank.filter(q=>(q.concept_ids||[]).includes(record.id));
  if(questions.length){
    const section=document.createElement('section'); section.className='anatomy-structure-section';
    const h=document.createElement('h4'); h.textContent=tOr('anatomy_seed_questions','Seed quiz questions'); section.appendChild(h);
    questions.slice(0,3).forEach(question=>{
      const details=document.createElement('details'); details.className='anatomy-seed-question';
      const summary=document.createElement('summary'); summary.textContent=question.prompt; details.appendChild(summary);
      const answer=document.createElement('p'); answer.innerHTML=`<strong>${escapeHTML(tOr('answer','Answer'))}:</strong> ${escapeHTML(question.correct_answer||'')}`; details.appendChild(answer);
      if(question.explanation){ const explanation=document.createElement('p'); explanation.textContent=question.explanation; details.appendChild(explanation); }
      section.appendChild(details);
    });
    card.appendChild(section);
  }

  const bridges=anatomyStructureClinicalBridges.filter(c=>(c.linked_concept_ids||[]).includes(record.id));
  bridges.forEach(bridge=>{
    const section=document.createElement('section'); section.className='anatomy-structure-section is-clinical';
    const h=document.createElement('h4'); h.textContent=bridge.title || tOr('anatomy_clinical_bridge','Clinical bridge'); section.appendChild(h);
    const p=document.createElement('p'); p.textContent=bridge.prompt || ''; section.appendChild(p);
    appendAnatomyListSection(section, tOr('anatomy_expected_points','Expected points'), bridge.expected_points || []);
    card.appendChild(section);
  });

  return card;
}

function getLocalizedMuscleName(row){
  const lang = normalizeLanguage(state.language);
  if(lang === 'Deutsch') return String(row?.german_muscle_name || row?.english_muscle_name || row?.latin_muscle_name || '').trim();
  if(lang === 'Slovensky') return String(row?.latin_muscle_name || row?.english_muscle_name || '').trim();
  return String(row?.english_muscle_name || row?.latin_muscle_name || '').trim();
}

function getUnifiedMuscleRegion(row){
  return String(row?.muscle_region_en || row?.muscle_region_sk || row?.muscle_region_ge || '').trim();
}

function getUnifiedMuscleCategory(row){
  return String(row?.muscle_category_en || row?.muscle_category_sk || row?.muscle_category_ge || '').trim();
}

function muscleMatchesUnifiedFilters(row){
  const source = String(row?.__structure?.id || row?.structure_id || '').trim();
  const record = source && anatomyStructureIndex?.byId?.get ? anatomyStructureIndex.byId.get(source) : null;
  return record ? anatomyRecordMatchesUnifiedFilters(record) : true;
}

function anatomyRecordMatchesUnifiedFilters(record){
  if(!record) return false;
  const major = getAnatomyStudyMajorRegion(record);
  const part = getAnatomyStudySubregion(record);
  const structureGroup = getAnatomyStudyStructureGroup(record);
  if(anatomySelectedMajorRegions.size && !anatomySelectedMajorRegions.has(major)) return false;
  if(anatomySelectedSubregions.size && !anatomySelectedSubregions.has(part)) return false;
  if(anatomySelectedStructureGroups.size && !anatomySelectedStructureGroups.has(structureGroup)) return false;
  return true;
}

function getAnatomyModuleFilterCounts(structures, valueGetter, predicate = null){
  const counts = new Map();
  for(const record of (structures || [])){
    if(predicate && !predicate(record)) continue;
    const value = String(valueGetter(record) || '').trim();
    if(value) counts.set(value, (counts.get(value) || 0) + 1);
  }
  return counts;
}

function anatomyRecordMatchesMajorSelection(record){
  return !anatomySelectedMajorRegions.size || anatomySelectedMajorRegions.has(getAnatomyStudyMajorRegion(record));
}

function anatomyRecordMatchesMajorAndPartSelection(record){
  if(!anatomyRecordMatchesMajorSelection(record)) return false;
  return !anatomySelectedSubregions.size || anatomySelectedSubregions.has(getAnatomyStudySubregion(record));
}

function pruneAnatomyModuleSelections(structures = null){
  const rows = Array.isArray(structures) ? structures : (Array.isArray(anatomyStructureDataset?.structures) ? anatomyStructureDataset.structures : []);
  const availableMajors = new Set(rows.map(getAnatomyStudyMajorRegion).filter(Boolean));
  for(const value of [...anatomySelectedMajorRegions]) if(!availableMajors.has(value)) anatomySelectedMajorRegions.delete(value);

  // The hierarchy is intentionally progressive. A child selection never survives
  // after its parent level is cleared, otherwise hidden filters would still affect results.
  if(!anatomySelectedMajorRegions.size){
    anatomySelectedSubregions.clear();
    anatomySelectedStructureGroups.clear();
    return;
  }

  const availableParts = new Set(rows.filter(anatomyRecordMatchesMajorSelection).map(getAnatomyStudySubregion).filter(Boolean));
  for(const value of [...anatomySelectedSubregions]) if(!availableParts.has(value)) anatomySelectedSubregions.delete(value);
  if(!anatomySelectedSubregions.size){
    anatomySelectedStructureGroups.clear();
    return;
  }

  const availableStructures = new Set(rows.filter(anatomyRecordMatchesMajorAndPartSelection).map(getAnatomyStudyStructureGroup).filter(Boolean));
  for(const value of [...anatomySelectedStructureGroups]) if(!availableStructures.has(value)) anatomySelectedStructureGroups.delete(value);
}

function scoreUnifiedMuscle(row, rawQuery, mode = 'any'){
  const q = normalizeSearchText(rawQuery);
  if(!q) return 1;
  const fields = {
    name: [row?.english_muscle_name, row?.latin_muscle_name, row?.german_muscle_name],
    region: [getUnifiedMuscleRegion(row), getUnifiedMuscleCategory(row)],
    system: ['muscular system'],
    details: [row?.movement_function, row?.innervation, row?.blood_supply, row?.origo, row?.insercio, row?.muscle_part]
  };
  const chosen = mode === 'any' ? Object.values(fields).flat() : (fields[mode] || Object.values(fields).flat());
  let score = 0;
  chosen.forEach((value, index)=>{
    const text = normalizeSearchText(value);
    if(!text) return;
    const weight = mode === 'any' && index < 2 ? 10 : 0;
    if(text === q) score = Math.max(score, 110 + weight);
    else if(text.startsWith(q)) score = Math.max(score, 96 + weight);
    else if(text.includes(q)) score = Math.max(score, 78 + weight);
    else {
      const tokens = q.split(' ').filter(Boolean);
      if(tokens.length && tokens.every(token=>text.includes(token))) score = Math.max(score, 68 + weight);
    }
  });
  return score;
}

function renderUnifiedMuscleCard(row, highlightQuery){
  const card = document.createElement('article');
  card.className = 'anatomy-structure-result anatomy-muscle-result';
  const head = document.createElement('div');
  head.className = 'anatomy-structure-head';
  const titleWrap = document.createElement('div');
  const eyebrow = document.createElement('div');
  eyebrow.className = 'anatomy-structure-eyebrow';
  eyebrow.textContent = tOr('muscle', 'Muscle');
  const title = document.createElement('h3');
  appendHighlightedText(title, getLocalizedMuscleName(row) || tOr('muscle', 'Muscle'), highlightQuery);
  titleWrap.append(eyebrow, title);
  if(row?.latin_muscle_name){
    const latin = document.createElement('div');
    latin.className = 'anatomy-structure-latin';
    latin.textContent = row.latin_muscle_name;
    titleWrap.appendChild(latin);
  }
  head.appendChild(titleWrap);
  const badges = document.createElement('div');
  badges.className = 'anatomy-structure-badges';
  [getUnifiedMuscleRegion(row), getUnifiedMuscleCategory(row)].filter(Boolean).forEach(value=>{
    const badge = document.createElement('span');
    badge.className = 'anatomy-structure-badge';
    badge.textContent = value;
    badges.appendChild(badge);
  });
  head.appendChild(badges);
  card.appendChild(head);
  addMuscleField(card, tOr('muscle_search_origo', 'Origo'), row?.origo, null, false);
  addMuscleField(card, tOr('muscle_search_insercio', 'Insercio'), row?.insercio, null, false);
  addMuscleField(card, tOr('muscle_search_innervation', 'Innervation'), row?.innervation, null, false);
  addMuscleField(card, tOr('muscle_search_blood_supply', 'Blood supply'), row?.blood_supply, null, false);
  addMuscleField(card, tOr('muscle_type_of_movement', 'Movement'), row?.movement_function, null, false);
  if(row?.muscle_part) addMuscleField(card, tOr('muscle_search_muscle_part', 'Parts of muscle'), row.muscle_part, null, false);
  return card;
}

function renderMuscleSearchResults(){
  const input = document.getElementById('muscle-search-input');
  const fieldSel = document.getElementById('muscle-search-field');
  const results = document.getElementById('muscle-search-results');
  if(!input || !results) return;
  const rawQuery = input.value.trim();
  const mode = fieldSel?.value || 'any';
  const hasFilters = anatomySelectedMajorRegions.size || anatomySelectedSubregions.size || anatomySelectedStructureGroups.size;
  results.innerHTML = '';

  if(rawQuery.length < 2 && !hasFilters){
    const empty = document.createElement('div');
    empty.className = 'anatomy-structure-empty';
    const title = document.createElement('strong');
    title.textContent = tOr('anatomy_unified_empty_title', 'Browse the anatomy library');
    const copy = document.createElement('span');
    copy.textContent = tOr('anatomy_unified_empty_copy', 'Choose a region to begin, then narrow by part of region and structure type, or search directly.');
    empty.append(title, copy);
    results.appendChild(empty);
    return;
  }

  let structureHits = [];
  if(rawQuery.length >= 2){
    structureHits = searchAnatomyStructures(rawQuery, anatomyStructureIndex, {
      maxResults: 220
    }).filter(hit=>anatomyRecordMatchesUnifiedFilters(hit.record));
    if(mode !== 'any'){
      structureHits = structureHits.filter(hit=>{
        const flat = anatomyTerms.find(row=>row.id === hit.id) || {};
        if(mode === 'name') return [flat.english_term, flat.latin_term, flat.german_term, flat.synonyms].some(value=>includesQuery(value, rawQuery));
        if(mode === 'region') return includesQuery(flat.region, rawQuery);
        if(mode === 'system') return includesQuery(flat.system, rawQuery);
        if(mode === 'details') return [flat.related_structures, flat.key_features, flat.clinical_notes, flat.notes, JSON.stringify(flat.__structure?.details || {})].some(value=>includesQuery(value, rawQuery));
        return true;
      });
    }
  }else{
    structureHits = (anatomyStructureIndex?.rows || [])
      .filter(item=>anatomyRecordMatchesUnifiedFilters(item.record))
      .map(item=>({ id:item.id, record:item.record, score:1, matchedFields:['filter'] }));
  }

  if(hasFilters){
    structureHits.sort((a,b)=>String(getStructureTerm(a.record,'en') || getStructureTerm(a.record,'la') || a.id).localeCompare(String(getStructureTerm(b.record,'en') || getStructureTerm(b.record,'la') || b.id), undefined, { sensitivity:'base' }));
  }

  if(!structureHits.length){
    results.textContent = tOr('anatomy_no_results','No anatomy structures found.');
    return;
  }

  const limit = 80;
  structureHits.slice(0, limit).forEach(hit=>{
    const card = renderAnatomyStructureCard(hit, rawQuery);
    if(card) results.appendChild(card);
  });
  if(structureHits.length > limit){
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = `${tOr('showing_first','Showing first')} ${limit} ${tOr('results','results')}.`;
    results.appendChild(note);
  }
}

function addAnatomyActiveFilterChip(container, label, value, targetSet){
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'anatomy-active-filter';
  chip.innerHTML = `<span>${escapeHTML(label)}</span><b aria-hidden="true">×</b>`;
  chip.addEventListener('click', ()=>{
    targetSet.delete(value);
    pruneAnatomyModuleSelections();
    renderMuscleRegionList();
    renderMuscleSearchResults();
  });
  container.appendChild(chip);
}

function renderAnatomyTaxonomyStep({ number, title, helper = '', disabled = false }){
  const section = document.createElement('section');
  section.className = `anatomy-taxonomy-step${disabled ? ' is-disabled' : ''}`;
  const head = document.createElement('div');
  head.className = 'anatomy-taxonomy-step-head';
  const badge = document.createElement('span');
  badge.className = 'anatomy-taxonomy-step-number';
  badge.textContent = String(number);
  const copy = document.createElement('div');
  const heading = document.createElement('strong');
  heading.textContent = title;
  copy.appendChild(heading);
  if(helper){
    const note = document.createElement('small');
    note.textContent = helper;
    copy.appendChild(note);
  }
  head.append(badge, copy);
  section.appendChild(head);
  return section;
}

function appendAnatomyTaxonomyChoices(container, values, selectedSet, onToggle){
  const grid = document.createElement('div');
  grid.className = 'anatomy-filter-chip-grid anatomy-taxonomy-choice-grid';
  for(const item of (values || [])){
    const value = typeof item === 'string' ? item : item.value;
    const count = typeof item === 'string' ? null : item.count;
    const button = document.createElement('button');
    button.type = 'button';
    const active = selectedSet.has(value);
    button.className = `anatomy-filter-option anatomy-taxonomy-choice${active ? ' is-active' : ''}`;
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    const label = document.createElement('span');
    label.textContent = value;
    button.appendChild(label);
    if(count !== null && count !== undefined){
      const number = document.createElement('small');
      number.textContent = String(count);
      button.appendChild(number);
    }
    button.addEventListener('click', ()=>onToggle(value));
    grid.appendChild(button);
  }
  container.appendChild(grid);
}

function renderMuscleRegionList(){
  const list = document.getElementById('muscle-region-list');
  if(!list) return;
  list.innerHTML = '';
  const structures = Array.isArray(anatomyStructureDataset?.structures) ? anatomyStructureDataset.structures : [];
  pruneAnatomyModuleSelections(structures);

  const selectedCount = anatomySelectedMajorRegions.size + anatomySelectedSubregions.size + anatomySelectedStructureGroups.size;
  const toolbar = document.createElement('div');
  toolbar.className = 'anatomy-filter-toolbar';
  const toolbarTop = document.createElement('div');
  toolbarTop.className = 'anatomy-filter-toolbar-top';
  const status = document.createElement('strong');
  status.textContent = selectedCount
    ? `${tOr('active_filters','Active filters')}: ${selectedCount}`
    : tOr('anatomy_no_active_filters','No filters selected');
  const clear = document.createElement('button');
  clear.type = 'button';
  clear.className = 'anatomy-filter-clear';
  clear.textContent = tOr('clear_filters','Clear filters');
  clear.disabled = selectedCount === 0;
  clear.addEventListener('click', ()=>{
    anatomySelectedMajorRegions.clear();
    anatomySelectedSubregions.clear();
    anatomySelectedStructureGroups.clear();
    renderMuscleRegionList();
    renderMuscleSearchResults();
  });
  toolbarTop.append(status, clear);
  toolbar.appendChild(toolbarTop);
  if(selectedCount){
    const active = document.createElement('div');
    active.className = 'anatomy-active-filters';
    anatomySelectedMajorRegions.forEach(value=>addAnatomyActiveFilterChip(active, value, value, anatomySelectedMajorRegions));
    anatomySelectedSubregions.forEach(value=>addAnatomyActiveFilterChip(active, value, value, anatomySelectedSubregions));
    anatomySelectedStructureGroups.forEach(value=>addAnatomyActiveFilterChip(active, value, value, anatomySelectedStructureGroups));
    toolbar.appendChild(active);
  }
  list.appendChild(toolbar);

  const majorCounts = getAnatomyModuleFilterCounts(structures, getAnatomyStudyMajorRegion);
  const majorOptions = sortStudyTaxonomyOptions('__study_region_major', [...majorCounts.keys()])
    .map(value=>({ value, count:majorCounts.get(value) || 0 }));
  const regionStep = renderAnatomyTaxonomyStep({
    number:1,
    title:tOr('study_anatomy_region','Region'),
    helper:tOr('anatomy_taxonomy_region_help','Choose one or more anatomical regions.')
  });
  appendAnatomyTaxonomyChoices(regionStep, majorOptions, anatomySelectedMajorRegions, value=>{
    if(anatomySelectedMajorRegions.has(value)) anatomySelectedMajorRegions.delete(value); else anatomySelectedMajorRegions.add(value);
    pruneAnatomyModuleSelections(structures);
    renderMuscleRegionList();
    renderMuscleSearchResults();
  });
  list.appendChild(regionStep);

  if(anatomySelectedMajorRegions.size){
    const partStep = renderAnatomyTaxonomyStep({
      number:2,
      title:tOr('study_anatomy_subregion','Part of region'),
      helper:tOr('anatomy_taxonomy_subregion_help','Only parts belonging to the selected region are shown.')
    });
    const groups = [];
    for(const major of sortStudyTaxonomyOptions('__study_region_major', [...anatomySelectedMajorRegions])){
      const partCounts = getAnatomyModuleFilterCounts(
        structures,
        getAnatomyStudySubregion,
        record=>getAnatomyStudyMajorRegion(record) === major
      );
      const values = sortStudyTaxonomyOptions('__study_region_part', [...partCounts.keys()])
        .map(value=>({ value, count:partCounts.get(value) || 0 }));
      if(values.length) groups.push({ major, values });
    }
    groups.forEach(group=>{
      const parent = document.createElement('div');
      parent.className = 'anatomy-taxonomy-parent-group';
      const parentTitle = document.createElement('div');
      parentTitle.className = 'anatomy-taxonomy-parent-title';
      parentTitle.textContent = group.major;
      parent.appendChild(parentTitle);
      appendAnatomyTaxonomyChoices(parent, group.values, anatomySelectedSubregions, value=>{
        if(anatomySelectedSubregions.has(value)) anatomySelectedSubregions.delete(value); else anatomySelectedSubregions.add(value);
        pruneAnatomyModuleSelections(structures);
        renderMuscleRegionList();
        renderMuscleSearchResults();
      });
      partStep.appendChild(parent);
    });
    list.appendChild(partStep);
  }

  if(anatomySelectedSubregions.size){
    const typeCounts = getAnatomyModuleFilterCounts(
      structures,
      getAnatomyStudyStructureGroup,
      anatomyRecordMatchesMajorAndPartSelection
    );
    const typeOptions = sortStudyTaxonomyOptions('__study_structure_group', [...typeCounts.keys()])
      .map(value=>({ value, count:typeCounts.get(value) || 0 }));
    const typeStep = renderAnatomyTaxonomyStep({
      number:3,
      title:tOr('study_anatomy_structure_type','Structure type'),
      helper:tOr('anatomy_taxonomy_structure_help','Choose one or more structure types available in the selected parts.')
    });
    appendAnatomyTaxonomyChoices(typeStep, typeOptions, anatomySelectedStructureGroups, value=>{
      if(anatomySelectedStructureGroups.has(value)) anatomySelectedStructureGroups.delete(value); else anatomySelectedStructureGroups.add(value);
      renderMuscleRegionList();
      renderMuscleSearchResults();
    });
    list.appendChild(typeStep);
  }
}

function buildMuscleQuizPool(){
  const regions = [...muscleQuizSelectedRegions];
  const categories = [...muscleQuizSelectedCategories];
  if(regions.length === 0 || categories.length === 0) return [];
  return muscleTerms.filter(r => {
    const regionKey = getMuscleRegionKey(r);
    const catKey = getMuscleCategoryKey(r);
    return regions.includes(regionKey) && categories.includes(`${regionKey}||${catKey}`);
  });
}

function renderMuscleQuizFields(){
  const fields = document.getElementById('muscle-quiz-fields');
  const area = document.getElementById('muscle-quiz-area');
  if(!fields || !area) return;
  fields.innerHTML = '';
  if(!muscleQuizCurrent){
    area.classList.add('hidden');
    return;
  }
  const toggleHead = document.createElement('div');
  toggleHead.className = 'muscle-quiz-toggle-head';
  const toggleHeadText = document.createElement('span');
  toggleHeadText.className = 'muscle-quiz-toggle-head-text';
  toggleHeadText.innerHTML = `${tOr('muscle_quiz_always', 'Always')}<br>${tOr('reveal', 'Reveal')}`;
  toggleHead.appendChild(toggleHeadText);
  fields.appendChild(toggleHead);

  const v = (value, key)=> {
    if(muscleQuizRevealed || muscleQuizPersistentFields.has(key) || muscleQuizTempFields.has(key)){
      return value || '-';
    }
    return MUSCLE_HIDDEN;
  };
  addMuscleField(fields, tOr('muscle_search_region', 'Region'), v(getMuscleRegionLabel(muscleQuizCurrent), 'region'), 'region', true);
  addMuscleField(fields, tOr('muscle_search_category', 'Category'), v(getMuscleCategoryLabel(muscleQuizCurrent), 'category'), 'category', true);
  addMuscleField(fields, tOr('muscle_search_latin_name', 'Latin name'), v(muscleQuizCurrent.latin_muscle_name, 'latin'), 'latin', true);
  addMuscleField(fields, tOr('muscle_search_english_name', 'English name'), v(muscleQuizCurrent.english_muscle_name, 'english'), 'english', true);
  if(normalizeLanguage(state.language) === 'Deutsch') addMuscleField(fields, 'Deutscher Name', v(muscleQuizCurrent.german_muscle_name, 'german'), 'german', true);
  addMuscleField(fields, tOr('muscle_search_muscle_part', 'Parts of muscle'), v(muscleQuizCurrent.muscle_part, 'part'), 'part', true);
  addMuscleField(fields, tOr('muscle_search_origo', 'Origo'), v(muscleQuizCurrent.origo, 'origo'), 'origo', true);
  addMuscleField(fields, tOr('muscle_search_insercio', 'Insercio'), v(muscleQuizCurrent.insercio, 'insercio'), 'insercio', true);
  addMuscleField(fields, tOr('muscle_search_blood_supply', 'Blood supply'), v(muscleQuizCurrent.blood_supply, 'blood_supply'), 'blood_supply', true);
  addMuscleField(fields, tOr('muscle_search_innervation', 'Innervation'), v(muscleQuizCurrent.innervation, 'innervation'), 'innervation', true);
  addMuscleField(fields, tOr('muscle_type_of_movement', 'Movement'), v(getMuscleMovementFunction(muscleQuizCurrent), 'movement'), 'movement', true);
  area.classList.remove('hidden');
}

function showNextMuscle(){
  if(!muscleQuizPool || muscleQuizPool.length === 0) return;
  muscleQuizCurrent = muscleQuizPool[Math.floor(Math.random() * muscleQuizPool.length)];
  muscleQuizRevealed = false;
  muscleQuizTempFields.clear();
  renderMuscleQuizFields();
}

function setMuscleQuizSetupCollapsed(collapsed){
  const setup = document.getElementById("muscle-quiz-setup");
  const toggleBtn = document.getElementById("muscle-quiz-settings-toggle");
  if(setup) setup.classList.toggle("hidden", !!collapsed);
  if(toggleBtn){
    toggleBtn.classList.toggle("hidden", !collapsed);
    toggleBtn.textContent = collapsed
      ? tOr("quiz_settings_show", "Show quiz settings")
      : tOr("quiz_settings_hide", "Hide quiz settings");
  }
}

function startMuscleQuiz(){
  const msg = document.getElementById('muscle-quiz-msg');
  if(msg) msg.textContent = '';
  muscleQuizPool = buildMuscleQuizPool();
  if(muscleQuizPool.length === 0){
    if(msg) msg.textContent = t('muscle_quiz_select_region') || 'Select a region and at least one group with data.';
    muscleQuizCurrent = null;
    renderMuscleQuizFields();
    return;
  }
  showNextMuscle();
  setMuscleQuizSetupCollapsed(true);
}

function refreshMuscleTrainingUI(){
  populateAnatomySearchFieldOptions();
  syncAnatomySearchPlaceholder();
  syncAnatomyDatasetCopy();
  renderMuscleRegionList();
  renderMuscleQuizFields();
  renderMuscleSearchResults();
}

async function ensureAnatomyWorkspaceDatasetLoaded(){
  await Promise.all([ensureAnatomyTermsLoaded(), ensureMusclesLoaded()]);
  return { structures: anatomyTerms, muscles: muscleTerms };
}

function getLatinTerms(){
  return medicalTerms.filter(r => r && r.__dataset === LATIN_DATASET_KEY);
}

function getLatinUnitNumber(row){
  const direct = (
    row.unit_number ||
    row.unit ||
    row.lesson_number ||
    row.chapter_number ||
    ''
  ).trim();
  return direct || '';
}

function getLatinSourceDefaultName(row){
  const src = String((row && row.__sourcePath) || '').toLowerCase();
  if(src.endsWith('latin_units.csv')) return tOr('latin_source_units', 'Units');
  if(src.endsWith('latin_greek.csv')) return tOr('latin_source_greek', 'Latin-Greek synonyms');
  if(src.endsWith('latin_abbreviations.csv')){
    const hint = [
      row.unit_name,
      row.section_name,
      row.category,
      row.notes,
      row.english_translation
    ].map(v => String(v || '').toLowerCase()).join(' ');
    if(/prescript|prescription|recept|rx\b/.test(hint)){
      return tOr('latin_source_abbreviations_prescriptions', 'Abbreviations in prescriptions');
    }
    return tOr('latin_source_abbreviations', 'Abbreviations in medicine');
  }
  if(src.endsWith('latin_remedies.csv')) return tOr('latin_source_remedies', 'Remedies');
  return String(row.__sourceLabel || '').trim();
}

function getLocalizedLatinUnitName(row, fallbackName){
  const src = String((row && row.__sourcePath) || '').toLowerCase();
  if(!src.endsWith('latin_units.csv')) return fallbackName;
  const unitNumber = String(getLatinUnitNumber(row) || '').trim();
  const keyByNumber = {
    '1': 'latin_unit_name_1',
    '2': 'latin_unit_name_2',
    '3': 'latin_unit_name_3',
    '4': 'latin_unit_name_4',
    '5': 'latin_unit_name_5',
    '6': 'latin_unit_name_6',
    '7': 'latin_unit_name_7',
    '8': 'latin_unit_name_8',
    '9': 'latin_unit_name_9',
    '10': 'latin_unit_name_10',
    '11': 'latin_unit_name_11',
    '12': 'latin_unit_name_12',
    '13': 'latin_unit_name_13',
    '14': 'latin_unit_name_14'
  };
  const key = keyByNumber[unitNumber];
  if(!key) return fallbackName;
  return tOr(key, fallbackName);
}

function getLatinUnitName(row){
  const direct = (
    row.unit_name ||
    row.lesson_name ||
    row.chapter_name ||
    row.section_name ||
    ''
  ).trim();
  if(direct) return getLocalizedLatinUnitName(row, direct);
  return getLatinSourceDefaultName(row);
}

function getLatinUnitLabel(row){
  const number = getLatinUnitNumber(row);
  const name = getLatinUnitName(row);
  const unitWord = tOr('latin_quiz_unit_label', 'Unit');
  if(number && name) return `${unitWord} ${number} - ${name}`;
  if(number) return `${unitWord} ${number}`;
  if(name) return name;
  return tOr('latin_unit_unassigned', 'Unassigned unit');
}

function getLatinUnitKey(row){
  const number = getLatinUnitNumber(row);
  const name = getLatinUnitName(row);
  if(number || name) return `${number}||${name}`;
  return String(row.__sourcePath || 'latin_unknown');
}

function parseLatinUnitSortValue(unitNumber){
  const raw = String(unitNumber || '').trim();
  if(!raw) return { bucket: 2, num: Number.MAX_SAFE_INTEGER, text: '' };
  const appendix = raw.match(/^A(\d+)$/i);
  if(appendix) return { bucket: 1, num: Number(appendix[1]) || 0, text: raw };
  const normal = raw.match(/(\d+)/);
  if(normal) return { bucket: 0, num: Number(normal[1]) || 0, text: raw };
  return { bucket: 2, num: Number.MAX_SAFE_INTEGER, text: raw.toLowerCase() };
}

function compareLatinUnitEntries(a, b){
  const pa = parseLatinUnitSortValue(a.number);
  const pb = parseLatinUnitSortValue(b.number);
  if(pa.bucket !== pb.bucket) return pa.bucket - pb.bucket;
  if(pa.num !== pb.num) return pa.num - pb.num;
  return a.label.localeCompare(b.label, undefined, { sensitivity: 'base' });
}

function isIgnoredLatinUnitEntry(entry){
  const number = String(entry && entry.number || '').trim().toLowerCase();
  const label = String(entry && entry.label || '').trim().toLowerCase();
  const ignoredLabels = new Set(['units', 'lektionen', 'lekcie']);
  if(number === 'unit_number') return true;
  if(ignoredLabels.has(label)) return true;
  return false;
}

function getLatinUnitEntries(){
  const terms = getLatinTerms();
  const units = new Map();
  for(const r of terms){
    const key = getLatinUnitKey(r);
    if(!units.has(key)){
      units.set(key, {
        key,
        number: getLatinUnitNumber(r),
        label: getLatinUnitLabel(r),
        count: 0
      });
    }
    units.get(key).count += 1;
  }
  return [...units.values()]
    .filter(e => !isIgnoredLatinUnitEntry(e))
    .sort(compareLatinUnitEntries);
}

function getLatinPartOfSpeechValues(rows){
  const values = new Set();
  for(const r of rows){
    const pos = String(r.part_of_speech || '').trim();
    if(pos && pos.toLowerCase() !== 'part_of_speech') values.add(pos);
  }
  return [...values].sort((a,b)=>a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

function getLocalizedPartOfSpeechLabel(value){
  const raw = String(value || '').trim();
  if(!raw) return '';
  const key = `latin_pos_${raw.toLowerCase().replace(/\s+/g, '_')}`;
  return tOr(key, raw);
}

function getLatinResultFieldOrder(row){
  const src = String((row && row.__sourcePath) || '').toLowerCase();
  if(src.endsWith('latin_units.csv')){
    return [
      'latin_term',
      'latin_genitive',
      'part_of_speech',
      'gender',
      'english_translation',
      'german_translation',
      'slovak_translation',
      'english_definition',
      'german_definition',
      'slovak_definition',
      'notes'
    ];
  }
  if(src.endsWith('latin_greek.csv')){
    return [
      'latin_translation',
      'greek_translation',
      'english_translation',
      'german_translation',
      'slovak_translation'
    ];
  }
  if(src.endsWith('latin_abbreviations.csv')){
    return [
      'abbreviation',
      'full_form',
      'english_translation',
      'german_translation',
      'slovak_translation'
    ];
  }
  if(src.endsWith('latin_remedies.csv')){
    return [
      'name',
      'english_description',
      'german_description',
      'slovak_description'
    ];
  }
  return getRowHeaders(row);
}

function getLatinResultFields(row){
  const ordered = getLatinResultFieldOrder(row);
  const seen = new Set();
  const fields = [];
  for(const key of ordered){
    const k = String(key || '').trim();
    if(!k || seen.has(k)) continue;
    seen.add(k);
    const rawValue = String(row && row[k] || '').trim();
    if(!rawValue) continue;
    const value = k === 'part_of_speech' ? getLocalizedPartOfSpeechLabel(rawValue) : rawValue;
    fields.push({ key: k, label: getLatinHeaderLabel(k), value });
  }
  if(fields.length > 0) return fields;

  const fallback = [];
  for(const key of getRowHeaders(row)){
    const rawValue = String(row && row[key] || '').trim();
    if(!rawValue) continue;
    const value = key === 'part_of_speech' ? getLocalizedPartOfSpeechLabel(rawValue) : rawValue;
    fallback.push({ key, label: getLatinHeaderLabel(key), value });
  }
  return fallback;
}

function ensureLatinSearchUnitSelection(entries){
  if(entries.length === 0){
    latinSearchSelectedUnits.clear();
    return;
  }
  if(!latinSearchUnitsInitialized){
    entries.forEach(e => latinSearchSelectedUnits.add(e.key));
    latinSearchUnitsInitialized = true;
    return;
  }
  const keys = new Set(entries.map(e => e.key));
  [...latinSearchSelectedUnits].forEach(k => {
    if(!keys.has(k)) latinSearchSelectedUnits.delete(k);
  });
}

function renderLatinSearchFilters(){
  const list = document.getElementById('latin-search-units-filter');
  const allBtn = document.getElementById('latin-search-all-units');
  const clearBtn = document.getElementById('latin-search-clear-units');
  const fieldSel = document.getElementById('latin-search-field');
  const posSel = document.getElementById('latin-search-pos');
  if(!list || !allBtn || !clearBtn || !fieldSel || !posSel) return;

  const entries = getLatinUnitEntries();
  ensureLatinSearchUnitSelection(entries);
  list.innerHTML = '';

  if(entries.length === 0){
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = tOr('latin_no_terms_available', 'No Latin terms available.');
    list.appendChild(empty);
  } else {
    entries.forEach(entry => {
      const item = document.createElement('label');
      item.className = 'checkbox-item latin-filter-item';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.value = entry.key;
      cb.checked = latinSearchSelectedUnits.has(entry.key);
      cb.addEventListener('change', ()=>{
        if(cb.checked) latinSearchSelectedUnits.add(entry.key);
        else latinSearchSelectedUnits.delete(entry.key);
        allBtn.disabled = latinSearchSelectedUnits.size === entries.length;
        clearBtn.disabled = latinSearchSelectedUnits.size === 0;
        renderLatinSearchResults();
      });
      const span = document.createElement('span');
      span.textContent = entry.label;
      item.appendChild(cb);
      item.appendChild(span);
      list.appendChild(item);
    });
  }

  allBtn.disabled = entries.length === 0 || latinSearchSelectedUnits.size === entries.length;
  clearBtn.disabled = latinSearchSelectedUnits.size === 0;
  allBtn.onclick = ()=>{
    entries.forEach(e => latinSearchSelectedUnits.add(e.key));
    renderLatinSearchFilters();
    renderLatinSearchResults();
  };
  clearBtn.onclick = ()=>{
    latinSearchSelectedUnits.clear();
    renderLatinSearchFilters();
    renderLatinSearchResults();
  };

  const selectedPos = String(localStorage.getItem(LATIN_SEARCH_POS_KEY) || 'any');
  const hadValue = posSel.value;
  const keep = hadValue && hadValue !== 'any' ? hadValue : selectedPos;
  posSel.innerHTML = '';
  const anyOpt = document.createElement('option');
  anyOpt.value = 'any';
  anyOpt.textContent = tOr('any', 'Any');
  posSel.appendChild(anyOpt);
  const posValues = getLatinPartOfSpeechValues(getLatinTerms());
  posValues.forEach(pos => {
    const opt = document.createElement('option');
    opt.value = pos;
    opt.textContent = getLocalizedPartOfSpeechLabel(pos);
    posSel.appendChild(opt);
  });
  if([...posSel.options].some(o => o.value === keep)) posSel.value = keep;
  else posSel.value = 'any';

  const selectedField = String(localStorage.getItem(LATIN_SEARCH_FIELD_KEY) || 'any');
  if([...fieldSel.options].some(o => o.value === selectedField)) fieldSel.value = selectedField;
  else fieldSel.value = 'any';
}

function addLatinField(container, label, value, key, showToggles){
  const row = document.createElement('div');
  row.className = 'muscle-field';
  const l = document.createElement('div');
  l.className = 'muscle-field-label';
  if(showToggles && key){
    const toggle = document.createElement('label');
    toggle.className = 'latin-quiz-field-toggle';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = latinQuizPersistentFields.has(key);
    cb.addEventListener('change', ()=>{
      if(cb.checked) latinQuizPersistentFields.add(key);
      else latinQuizPersistentFields.delete(key);
      renderLatinQuizFields();
    });
    const text = document.createElement('span');
    text.textContent = label;
    toggle.appendChild(cb);
    toggle.appendChild(text);
    l.appendChild(toggle);
  } else {
    l.textContent = label;
  }
  const v = document.createElement('div');
  v.className = 'muscle-field-value';
  v.textContent = value || '-';
  row.appendChild(l);
  row.appendChild(v);

  if(showToggles && key && value === LATIN_HIDDEN){
    const coverBtn = document.createElement('button');
    coverBtn.type = 'button';
    coverBtn.className = 'muscle-field-cover';
    coverBtn.textContent = tOr('reveal', 'Reveal');
    coverBtn.addEventListener('click', ()=>{
      latinQuizTempFields.add(key);
      renderLatinQuizFields();
    });
    v.appendChild(coverBtn);
  }

  container.appendChild(row);
}

function renderLatinSearchResults(){
  const input = document.getElementById('latin-search-input');
  const fieldSel = document.getElementById('latin-search-field');
  const posSel = document.getElementById('latin-search-pos');
  const results = document.getElementById('latin-search-results');
  if(!input || !results) return;
  const q = input.value.trim().toLowerCase();
  results.innerHTML = '';
  if(q.length < 2) return;

  const selectedField = fieldSel ? fieldSel.value : 'any';
  const selectedPos = posSel ? posSel.value : 'any';
  const selectedUnits = latinSearchSelectedUnits;
  const terms = getLatinTerms();
  const matches = terms.filter(r => {
    if(selectedUnits.size === 0) return false;
    const unitLabel = getLatinUnitLabel(r);
    const unitKey = getLatinUnitKey(r);
    const partOfSpeech = String(r.part_of_speech || '').trim();
    if(selectedUnits.size > 0 && !selectedUnits.has(unitKey)) return false;
    if(selectedPos !== 'any' && partOfSpeech !== selectedPos) return false;
    const matchesSelectedField = (() => {
      if(selectedField === 'english_translation') return includesQuery(r.english_translation, q);
      if(selectedField === 'german_translation') return includesQuery(r.german_translation, q);
      if(selectedField === 'slovak_translation') return includesQuery(r.slovak_translation, q);
      if(selectedField === 'abbreviation') return includesQuery(r.abbreviation, q);
      if(selectedField === 'latin_like'){
        return (
          includesQuery(r.latin_translation, q) ||
          includesQuery(r.latin_term, q) ||
          includesQuery(r.full_form, q) ||
          includesQuery(r.name, q)
        );
      }
      return (
        includesQuery(unitLabel, q) ||
        includesQuery(getLatinSourceDefaultName(r), q) ||
        matchAnyHeader(r, q) ||
        includesQuery(r.latin_translation, q) ||
        includesQuery(r.latin_term, q) ||
        includesQuery(r.latin_genitive, q) ||
        includesQuery(r.gender, q) ||
        includesQuery(r.full_form, q) ||
        includesQuery(r.name, q) ||
        includesQuery(r.abbreviation, q) ||
        includesQuery(r.english_translation, q) ||
        includesQuery(r.german_translation, q) ||
        includesQuery(r.slovak_translation, q) ||
        includesQuery(r.english_definition, q) ||
        includesQuery(r.german_definition, q) ||
        includesQuery(r.slovak_definition, q) ||
        includesQuery(r.notes, q)
      );
    })();
    if(!matchesSelectedField) return false;
    return true;
  });

  const sortedMatches = [...matches].sort((a, b)=>{
    const ua = { number: getLatinUnitNumber(a), label: getLatinUnitLabel(a) };
    const ub = { number: getLatinUnitNumber(b), label: getLatinUnitLabel(b) };
    const unitCmp = compareLatinUnitEntries(ua, ub);
    if(unitCmp !== 0) return unitCmp;
    const aTerm = String(a.latin_term || '').trim();
    const bTerm = String(b.latin_term || '').trim();
    return aTerm.localeCompare(bTerm, undefined, { sensitivity: 'base' });
  });

  if(sortedMatches.length === 0){
    results.textContent = tOr('latin_search_no_results', 'No Latin terms found.');
    return;
  }

  const limit = 100;
  sortedMatches.slice(0, limit).forEach(r=>{
    const card = document.createElement('div');
    card.className = 'muscle-result';
    addMuscleField(card, tOr('latin_quiz_unit_label', 'Unit'), getLatinUnitLabel(r), null, false, q);
    const fields = getLatinResultFields(r);
    fields.forEach(f => addMuscleField(card, f.label, f.value, null, false, q));
    results.appendChild(card);
  });
  if(sortedMatches.length > limit){
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = `Showing first ${limit} results.`;
    results.appendChild(note);
  }
}

function renderLatinUnitList(){
  const list = document.getElementById('latin-unit-list');
  if(!list) return;
  list.innerHTML = '';
  const terms = getLatinTerms();
  if(terms.length === 0){
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = tOr('latin_no_terms_available', 'No Latin terms available.');
    list.appendChild(empty);
    return;
  }

  const units = new Map();
  for(const r of terms){
    const key = getLatinUnitKey(r);
    if(!units.has(key)){
      units.set(key, {
        key,
        number: getLatinUnitNumber(r),
        label: getLatinUnitLabel(r),
        count: 0
      });
    }
    units.get(key).count += 1;
  }

  const entries = [...units.values()]
    .filter(e => !isIgnoredLatinUnitEntry(e))
    .sort(compareLatinUnitEntries);
  const entryKeys = new Set(entries.map(e => e.key));
  [...latinQuizSelectedUnits].forEach(k => {
    if(!entryKeys.has(k)) latinQuizSelectedUnits.delete(k);
  });

  const controls = document.createElement('div');
  controls.className = 'muscle-region-controls';
  const clearAllBtn = document.createElement('button');
  clearAllBtn.type = 'button';
  clearAllBtn.className = 'muscle-region-action-btn danger';
  clearAllBtn.textContent = tOr('muscle_clear_all', 'Clear all');
  clearAllBtn.disabled = latinQuizSelectedUnits.size === 0;
  clearAllBtn.addEventListener('click', ()=>{
    const confirmText = tOr('latin_clear_all_confirm', 'Clear all selected units?');
    if(!window.confirm(confirmText)) return;
    latinQuizSelectedUnits.clear();
    renderLatinUnitList();
  });
  controls.appendChild(clearAllBtn);
  list.appendChild(controls);

  const grid = document.createElement('div');
  grid.className = 'checkbox-grid';
  for(const entry of entries){
    const item = document.createElement('label');
    item.className = 'checkbox-item';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.value = entry.key;
    cb.checked = latinQuizSelectedUnits.has(entry.key);
    cb.addEventListener('change', ()=>{
      if(cb.checked) latinQuizSelectedUnits.add(entry.key);
      else latinQuizSelectedUnits.delete(entry.key);
      clearAllBtn.disabled = latinQuizSelectedUnits.size === 0;
    });
    const span = document.createElement('span');
    span.textContent = entry.label;
    item.appendChild(cb);
    item.appendChild(span);
    grid.appendChild(item);
  }
  list.appendChild(grid);
}

function buildLatinQuizPool(){
  const selected = [...latinQuizSelectedUnits];
  if(selected.length === 0) return [];
  return getLatinTerms().filter(r => selected.includes(getLatinUnitKey(r)));
}

function renderLatinQuizFields(){
  const fields = document.getElementById('latin-quiz-fields');
  const area = document.getElementById('latin-quiz-area');
  if(!fields || !area) return;
  fields.innerHTML = '';
  if(!latinQuizCurrent){
    area.classList.add('hidden');
    return;
  }

  const v = (value, key)=> {
    if(latinQuizRevealed || latinQuizPersistentFields.has(key) || latinQuizTempFields.has(key)){
      return value || '-';
    }
    return LATIN_HIDDEN;
  };

  addLatinField(fields, tOr('latin_quiz_unit_label', 'Unit'), v(getLatinUnitLabel(latinQuizCurrent), 'unit'), 'unit', true);
  const quizFields = getLatinResultFields(latinQuizCurrent);
  quizFields.forEach(f => addLatinField(fields, f.label, v(f.value, f.key), f.key, true));
  area.classList.remove('hidden');
}

function showNextLatinTerm(){
  if(!latinQuizPool || latinQuizPool.length === 0) return;
  latinQuizCurrent = latinQuizPool[Math.floor(Math.random() * latinQuizPool.length)];
  latinQuizRevealed = false;
  latinQuizTempFields.clear();
  renderLatinQuizFields();
}

function startLatinQuiz(){
  const msg = document.getElementById('latin-quiz-msg');
  if(msg) msg.textContent = '';
  latinQuizPool = buildLatinQuizPool();
  if(latinQuizPool.length === 0){
    if(msg) msg.textContent = tOr('latin_quiz_select_unit', 'Select at least one unit with data.');
    latinQuizCurrent = null;
    renderLatinQuizFields();
    return;
  }
  showNextLatinTerm();
}

function refreshLatinTerminologyUI(){
  renderLatinSearchFilters();
  renderLatinUnitList();
  renderLatinQuizFields();
  const input = document.getElementById('latin-search-input');
  if(input && input.value.trim().length >= 2) renderLatinSearchResults();
}

// --- Latin course helpers ---
function courseText(value){
  return repairMojibake(String(value || "").trim());
}

function courseNonEmpty(values){
  return values.map(courseText).filter(Boolean);
}

function getCoursePartOfSpeechKey(value){
  const raw = courseText(value).toLowerCase();
  if(!raw) return "other";
  if(raw.includes("noun")) return "noun";
  if(raw.includes("adjective")) return "adjective";
  if(raw.includes("preposition")) return "preposition";
  if(raw.includes("conjunction")) return "conjunction";
  return "other";
}

function uniqueCourseValues(values){
  const seen = new Set();
  const out = [];
  for(const value of values){
    const text = courseText(value);
    if(!text) continue;
    const key = normalizeSearchLoose(text);
    if(seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

function latinCourseProgressKey(){
  const courseId = latinCourseState.activeCourseId || "latin-english";
  return `${LATIN_COURSE_PROGRESS_PREFIX}${courseId}:${getUserStorageKey()}`;
}

function latinCourseCloudProgressKey(){
  const courseId = latinCourseState.activeCourseId || "latin-english";
  return `${courseId}:${getUserStorageKey()}`;
}

function normalizeLatinCourseProgress(raw){
  const input = raw && typeof raw === "object" ? raw : {};
  return {
    completed: input.completed && typeof input.completed === "object" ? input.completed : {},
    scores: input.scores && typeof input.scores === "object" ? input.scores : {},
    updatedAt: String(input.updatedAt || input.updated_at || "")
  };
}

function loadLatinCourseProgress(){
  if(isProfileSessionActive()){
    userProfile = ensureProfileShape(userProfile);
    const bucket = userProfile.courses.latin_progress || {};
    const cloudKey = latinCourseCloudProgressKey();
    const profileProgress = normalizeLatinCourseProgress(bucket[cloudKey]);
    const localProgress = normalizeLatinCourseProgress(readJsonLS(latinCourseProgressKey(), null));
    const profileTs = profileTimeMs(profileProgress.updatedAt);
    const localTs = profileTimeMs(localProgress.updatedAt);
    const merged = profileTs >= localTs ? profileProgress : localProgress;
    if(localTs > profileTs){
      userProfile.courses.latin_progress[cloudKey] = deepClone(merged);
      markProfileDirty();
    }
    writeJsonLS(latinCourseProgressKey(), merged);
    return merged;
  }
  return normalizeLatinCourseProgress(readJsonLS(latinCourseProgressKey(), { completed: {}, scores: {} }));
}

function saveLatinCourseProgress(progress){
  const normalized = normalizeLatinCourseProgress(progress || { completed: {}, scores: {} });
  normalized.updatedAt = nowIso();
  writeJsonLS(latinCourseProgressKey(), normalized);
  if(isProfileSessionActive()){
    userProfile = ensureProfileShape(userProfile);
    userProfile.courses.latin_progress[latinCourseCloudProgressKey()] = deepClone(normalized);
    markProfileDirty();
  }
}

function setSyncLoadingScreen(open, message = ""){
  const overlay = document.getElementById("sync-loading-screen");
  const text = document.getElementById("sync-loading-text");
  if(text) text.textContent = String(message || "Synchronizing study progress with Google Drive...");
  if(!overlay) return;
  overlay.classList.toggle("open", !!open);
  overlay.setAttribute("aria-hidden", open ? "false" : "true");
}

function syncLatinCourseProgressWithProfile(){
  if(!isProfileSessionActive()) return;
  userProfile = ensureProfileShape(userProfile);
  const bucket = userProfile.courses.latin_progress;
  const activeUserKey = getUserStorageKey();
  const prefix = LATIN_COURSE_PROGRESS_PREFIX;
  for(let i = 0; i < localStorage.length; i += 1){
    const key = localStorage.key(i) || "";
    if(!key.startsWith(prefix)) continue;
    const rest = key.slice(prefix.length);
    const splitAt = rest.indexOf(":");
    if(splitAt <= 0) continue;
    const courseId = rest.slice(0, splitAt);
    const userKey = rest.slice(splitAt + 1) || activeUserKey;
    const cloudKey = `${courseId}:${userKey}`;
    const localProgress = normalizeLatinCourseProgress(readJsonLS(key, null));
    const remoteProgress = normalizeLatinCourseProgress(bucket[cloudKey]);
    const merged = profileTimeMs(localProgress.updatedAt) > profileTimeMs(remoteProgress.updatedAt)
      ? localProgress
      : remoteProgress;
    bucket[cloudKey] = deepClone(merged);
    writeJsonLS(key, merged);
  }
  for(const [cloudKey, progress] of Object.entries(bucket)){
    const splitAt = String(cloudKey).indexOf(":");
    if(splitAt <= 0) continue;
    const courseId = String(cloudKey).slice(0, splitAt);
    const userKey = String(cloudKey).slice(splitAt + 1);
    if(userKey !== activeUserKey) continue;
    writeJsonLS(`${prefix}${courseId}:${userKey}`, normalizeLatinCourseProgress(progress));
  }
  markProfileDirty();
}

function getLatinCourseDefinition(id = latinCourseState.activeCourseId){
  return LATIN_COURSE_DEFINITIONS.find(course => course.id === id) || LATIN_COURSE_DEFINITIONS[0];
}

function isLatinCourseTargetEnglish(){
  return getLatinCourseDefinition().target === "english";
}

function getCourseTargetValue(term){
  const cfg = getLatinCourseDefinition();
  return courseText(term && term[cfg.target]);
}

function getCourseTargetCandidates(terms = latinCourseState.unitOneTerms){
  return uniqueCourseValues((terms || []).map(term => getCourseTargetValue(term)));
}

function getCourseTargetHint(term){
  const cfg = getLatinCourseDefinition();
  if(cfg.target === "english") return courseNonEmpty([term.genitive, term.english]).join(" | ");
  return courseNonEmpty([term.genitive, term.slovak]).join(" | ");
}

function getCourseUiText(en, sk){
  return isLatinCourseTargetEnglish() ? en : sk;
}

function getCourseCaseLabel(value){
  const text = courseText(value).toLowerCase();
  if(isLatinCourseTargetEnglish()) return text;
  const map = {
    nominative: "nominat\u00edv",
    genitive: "genit\u00edv",
    accusative: "akuzat\u00edv",
    ablative: "ablat\u00edv"
  };
  return map[text] || text;
}

function getCourseNumberLabel(value){
  const text = courseText(value).toLowerCase();
  if(isLatinCourseTargetEnglish()) return text;
  const map = {
    singular: "singul\u00e1r",
    plural: "plur\u00e1l"
  };
  return map[text] || text;
}

function getCourseDeclensionMeta(row){
  if(isLatinCourseTargetEnglish()) return courseNonEmpty([row.example_word, row.note]).join(" | ");
  return row.meaning_sk || row.example_word || "";
}

function getCourseConstructionBody(row, type){
  if(isLatinCourseTargetEnglish()){
    if(type === "adjective") return row.rule || "Adjective agrees with the noun.";
    return row.note || row.dependent_case || row.governing_case || "";
  }
  return courseNonEmpty([row.meaning_sk, type === "adjective" ? "zhoda pr\u00eddavn\u00e9ho mena" : row.dependent_case || row.governing_case]).join(" | ");
}

function normalizeCourseColorIntensity(value){
  const numeric = Number(value);
  if(numeric >= 3) return 3;
  if(numeric <= 1) return 1;
  return 2;
}

function getCourseColorIntensityLabel(value){
  const intensity = normalizeCourseColorIntensity(value);
  if(intensity === 1) return tOr("courses_color_level_1", "Low");
  if(intensity === 3) return tOr("courses_color_level_3", "High");
  return tOr("courses_color_level_2", "Medium");
}

function latinCourseTermId(row){
  return [
    row && row.__sourcePath,
    row && row.unit_number,
    row && row.latin_term,
    row && row.english_translation,
    row && row.slovak_translation
  ].map(v => String(v || "").trim()).join("|");
}

function mapLatinCourseTerm(row){
  return {
    id: latinCourseTermId(row),
    latin: courseText(row && (row.latin_term || row.latin_translation || row.full_form || row.name)),
    genitive: courseText(row && row.latin_genitive),
    partOfSpeech: courseText(row && row.part_of_speech),
    gender: courseText(row && row.gender),
    english: courseText(row && (row.english_translation || row.english_description || row.english_definition)),
    german: courseText(row && (row.german_translation || row.german_description || row.german_definition)),
    slovak: courseText(row && (row.slovak_translation || row.slovak_description || row.slovak_definition)),
    note: courseText(row && (row.notes || row.english_definition || row.slovak_definition || row.german_definition))
  };
}

function getLatinCourseUnitOneTerms(){
  return getLatinTerms()
    .filter(row => {
      const src = String(row && row.__sourcePath || "").toLowerCase();
      if(!src.endsWith("latin_units.csv")) return false;
      const num = String(row.unit_number || "").trim();
      const name = String(row.unit_name || "").toLowerCase();
      return num === "1" || name.includes("1st") || name.includes("a-declension");
    })
    .map(mapLatinCourseTerm)
    .filter(term => term.latin && (term.english || term.slovak || term.german));
}

async function loadLatinCourseTable(path){
  try{
    const text = await loadBaseFile(path);
    const rows = rowsToObjects(parseCSVLines(text));
    return rows.map(row => {
      const out = {};
      for(const [key, value] of Object.entries(row || {})){
        out[key] = courseText(value);
      }
      return out;
    });
  }catch(e){
    console.warn("Latin course table load failed:", path, e);
    return [];
  }
}

function getCourseProgressForLesson(lessonId){
  const progress = loadLatinCourseProgress();
  const score = progress.scores[String(lessonId || "")] || null;
  return score && typeof score === "object" ? score : { correct: 0, total: 0 };
}

function isCourseLessonCompleted(lessonId){
  return !!loadLatinCourseProgress().completed[String(lessonId || "")];
}

function isCourseLessonUnlocked(index){
  if(index <= 0) return true;
  const progress = loadLatinCourseProgress();
  const prev = latinCourseState.lessons[index - 1];
  return !!(prev && progress.completed[prev.id]);
}

function getActiveCourseLesson(){
  return latinCourseState.lessons.find(lesson => lesson.id === latinCourseState.activeLessonId) || latinCourseState.lessons[0] || null;
}

function setActiveCourseLesson(id){
  const index = latinCourseState.lessons.findIndex(lesson => lesson.id === id);
  if(index < 0 || !isCourseLessonUnlocked(index)) return;
  latinCourseState.activeLessonId = id;
  latinCourseState.activeExerciseIndex = 0;
  latinCourseState.checked = false;
  latinCourseState.correctInSession = 0;
  latinCourseState.attemptedInSession = 0;
  latinCourseState.selectedDragToken = "";
  document.getElementById("course-shell")?.classList.remove("show-map");
  renderLatinCourseUI();
}

function pickCourseItems(items, count){
  const copy = [...items];
  shuffle(copy);
  return copy.slice(0, Math.max(0, count));
}

function buildCourseChoiceExercise({ title, prompt, answer, candidates, explanation, speakOptions = false, speakPrompt = false }){
  const correct = courseText(answer);
  const options = uniqueCourseValues([correct, ...pickCourseItems(candidates.filter(v => courseText(v) !== correct), 5)]).slice(0, 4);
  while(options.length < 4 && candidates.length){
    const candidate = courseText(candidates[Math.floor(Math.random() * candidates.length)]);
    if(candidate && !options.includes(candidate)) options.push(candidate);
    else break;
  }
  shuffle(options);
  return {
    type: "choice",
    title,
    prompt,
    answer: correct,
    options,
    explanation: courseText(explanation),
    speakOptions: !!speakOptions,
    speakPrompt: !!speakPrompt
  };
}

function buildCourseMatchingExercise({ title, prompt, pairs, speakTokens = false }){
  const cleaned = pairs
    .map(pair => ({ left: courseText(pair.left), right: courseText(pair.right), hint: courseText(pair.hint) }))
    .filter(pair => pair.left && pair.right);
  const tokens = cleaned.map(pair => pair.right);
  shuffle(tokens);
  return {
    type: "match",
    title,
    prompt,
    pairs: cleaned,
    tokens,
    speakTokens: !!speakTokens
  };
}

function buildCourseListeningMatchExercise({ title, prompt, pairs }){
  const cleaned = pairs
    .map(pair => ({
      left: courseText(pair.left),
      audio: courseText(pair.audio || pair.right),
      answer: courseText(pair.answer || pair.audio || pair.right),
      hint: courseText(pair.hint)
    }))
    .filter(pair => pair.left && pair.audio && pair.answer);
  const tokens = cleaned.map((pair, index) => ({
    id: `listen-${index}-${normalizeSearchLoose(pair.answer).slice(0, 18)}`,
    audio: pair.audio,
    answer: pair.answer
  }));
  shuffle(tokens);
  return {
    type: "listen-match",
    title,
    prompt,
    pairs: cleaned,
    tokens
  };
}

function buildCourseChartExercise({ title, prompt, rows, note, speakTokens = false }){
  const cleaned = rows
    .map(row => ({ label: courseText(row.label), answer: courseText(row.answer), meta: courseText(row.meta) }))
    .filter(row => row.label && row.answer);
  const tokens = cleaned.map(row => row.answer);
  shuffle(tokens);
  return {
    type: "chart",
    title,
    prompt,
    rows: cleaned,
    tokens,
    note: courseText(note),
    speakTokens: !!speakTokens
  };
}

function setLatinCourseExerciseState(exerciseIndex = 0){
  latinCourseState.activeExerciseIndex = exerciseIndex;
  latinCourseState.checked = false;
  latinCourseState.correctInSession = 0;
  latinCourseState.attemptedInSession = 0;
  latinCourseState.selectedDragToken = "";
}

function generateLatinCourseLessonExercises(lessonId, { scrollToDrill = false } = {}){
  const lesson = latinCourseState.lessons.find(item => item && item.id === lessonId);
  if(!lesson || typeof lesson.generateExercises !== "function") return;
  lesson.exercises = (lesson.generateExercises() || [])
    .filter(ex => ex && (ex.type !== "choice" || (ex.answer && ex.options.length >= 2)));
  latinCourseState.activeLessonId = lesson.id;
  setLatinCourseExerciseState(0);
  renderLatinCourseUI();
  if(scrollToDrill && lesson.exercises.length){
    document.querySelector(".course-drill-panel")?.scrollIntoView({
      behavior: prefersReducedMotion() ? "auto" : "smooth",
      block: "start"
    });
  }
}

function buildLatinCourseLessons(){
  const unitOne = latinCourseState.unitOneTerms;
  const nouns = unitOne.filter(term => /noun/i.test(term.partOfSpeech));
  const tables = latinCourseState.courseTables;
  const pronunciation = tables.pronunciation || [];
  const declension = tables.declension || [];
  const nounNoun = tables.nounNoun || [];
  const nounAdjective = tables.nounAdjective || [];
  const prepositionTable = tables.preposition || [];
  const theory = tables.theory || [];

  const cfg = getLatinCourseDefinition();
  const isEnglishTrack = cfg.target === "english";
  const targetCandidates = getCourseTargetCandidates(unitOne);
  const targetTerms = unitOne.filter(term => getCourseTargetValue(term));
  const targetNouns = nouns.filter(term => getCourseTargetValue(term));
  const trainPrefix = isEnglishTrack ? "Train" : "Tréning";
  const englishFoundationCards = [
    { label: "Word classes", title: "Nouns and adjectives", body: "Medical Latin most often works with nouns and adjectives." },
    { label: "Gender", title: "m. / f. / n.", body: "Nouns can be masculine, feminine, or neuter." },
    { label: "Number", title: "singular / plural", body: "The form of a word depends on singular or plural number." },
    { label: "Cases", title: "nominative, genitive, accusative, ablative", body: "For terminology, the dictionary form and genitive are especially important." },
    { label: "Declension", title: "genitive singular ending", body: "You identify the declension by the ending of the genitive singular." },
    { label: "Stem", title: "remove the ending", body: "You get the stem by removing the ending of the genitive singular." }
  ];
  const courseTheoryCards = isEnglishTrack ? englishFoundationCards : [
    { label: "Slovn\u00e9 druhy", title: "Substant\u00edva a adjekt\u00edva", body: "V medic\u00ednskej latin\u010dine sa naj\u010dastej\u0161ie pracuje s podstatn\u00fdmi a pr\u00eddavn\u00fdmi menami." },
    { label: "Rod", title: "m. / f. / n.", body: "Podstatn\u00e9 men\u00e1 maj\u00fa mu\u017esk\u00fd, \u017eensk\u00fd alebo stredn\u00fd rod." },
    { label: "\u010c\u00edslo", title: "singul\u00e1r / plur\u00e1l", body: "Tvar slova z\u00e1vis\u00ed od jednotn\u00e9ho alebo mno\u017en\u00e9ho \u010d\u00edsla." },
    { label: "P\u00e1dy", title: "nominat\u00edv, genit\u00edv, akuzat\u00edv, ablat\u00edv", body: "Pre terminol\u00f3giu s\u00fa k\u013e\u00fa\u010dov\u00e9 najm\u00e4 slovn\u00edkov\u00fd tvar a genit\u00edv." },
    { label: "Deklin\u00e1cia", title: "genit\u00edv singul\u00e1ru", body: "Deklin\u00e1ciu rozozn\u00e1va\u0161 pod\u013ea koncovky genit\u00edvu singul\u00e1ru." },
    { label: "Kme\u0148", title: "odober koncovku", body: "Kme\u0148 z\u00edska\u0161 odstr\u00e1nen\u00edm koncovky genit\u00edvu singul\u00e1ru." }
  ];
  const targetCourseTerms = targetTerms.length ? targetTerms : unitOne;
  const targetChoicePrompt = term => isEnglishTrack
    ? `Choose the English meaning of ${term.latin}.`
    : `Vyber slovensk\u00fd v\u00fdznam pre ${term.latin}.`;
  const translationTitle = isEnglishTrack ? "English translation" : "Slovensk\u00fd preklad";
  const latinToTargetLabel = isEnglishTrack ? "Latin -> English" : "Latin\u010dina -> Sloven\u010dina";
  const buildTermCardBody = term => courseNonEmpty([courseText(term && term.gender), courseText(term && term.genitive), getCourseTargetValue(term)]).join(" | ");
  const buildStudyCards = terms => (terms || []).map(term => ({
    label: "",
    title: courseText(term && term.latin),
    body: buildTermCardBody(term),
    gender: courseText(term && term.gender),
    genitive: courseText(term && term.genitive),
    partOfSpeech: courseText(term && term.partOfSpeech),
    partOfSpeechLabel: getLocalizedPartOfSpeechLabel(term && term.partOfSpeech),
    partOfSpeechKey: getCoursePartOfSpeechKey(term && term.partOfSpeech),
    translation: getCourseTargetValue(term)
  }));
  const buildChoiceExercisesForTerms = terms => (terms || []).map(term => buildCourseChoiceExercise({
    title: translationTitle,
    prompt: targetChoicePrompt(term),
    answer: getCourseTargetValue(term),
    candidates: targetCandidates,
    explanation: buildTermCardBody(term),
    speakOptions: isEnglishTrack
  }));
  const pickCourseTermSet = (count = 10) => pickCourseItems(targetCourseTerms, Math.min(count, targetCourseTerms.length));
  const chapter32Terms = pickCourseTermSet(10);
  const chapter33Terms = pickCourseTermSet(10);
  const chartCaseRows = forms => forms.map(row => ({
    label: `${getCourseNumberLabel("singular")} ${getCourseCaseLabel(row.case)}`,
    answer: row.form,
    meta: row.meta
  }));
  const constructionTypeOptions = isEnglishTrack
    ? ["noun + noun (genitive)", "noun + adjective (agreement)", "preposition + noun", "combined clinical term"]
    : ["substant\u00edvum + substant\u00edvum (genit\u00edv)", "substant\u00edvum + adjekt\u00edvum (zhoda)", "predlo\u017eka + substant\u00edvum", "kombinovan\u00fd klinick\u00fd term\u00edn"];
  const constructionTheoryArticle = isEnglishTrack ? [
    {
      heading: "Noun + noun (genitive)",
      paragraphs: ["The second noun is placed in the genitive and names what the head noun belongs to or specifies."],
      bullets: [
        "glandula linguae - gland of the tongue",
        "fractura costae - fracture of the rib",
        "caput femoris - head of the femur",
        "corpus vertebrae - body of the vertebra",
        "apex pulmonis - apex of the lung",
        "cavitas nasi - cavity of the nose",
        "radix dentis - root of the tooth",
        "collum humeri - neck of the humerus"
      ]
    },
    {
      heading: "Declension drill: glandula linguae",
      paragraphs: ["Only the head noun changes case here. The dependent noun lingua stays in genitive singular as linguae."],
      bullets: ["nom: glandula linguae", "gen: glandulae linguae", "acc: glandulam linguae", "abl: glandul\u0101 linguae"]
    },
    {
      heading: "Declension drill: caput femoris",
      paragraphs: ["The neuter noun caput changes its stem to capit- in the oblique cases, while femoris stays fixed in genitive singular."],
      bullets: ["nom: caput femoris", "gen: capitis femoris", "acc: caput femoris", "abl: capite femoris"]
    },
    {
      heading: "Noun + adjective (agreement)",
      paragraphs: ["The adjective must agree with the noun in gender, number, and case."],
      bullets: [
        "infarctus acutus - acute infarction",
        "musculus longus - long muscle",
        "vena profunda - deep vein",
        "nervus opticus - optic nerve",
        "ligamentum latum - broad ligament",
        "morbus chronicus - chronic disease",
        "corpus humanum - human body"
      ]
    },
    {
      heading: "Agreement drill: vena profunda",
      paragraphs: ["Both words change together because the adjective profunda has to mirror the noun vena."],
      bullets: ["nom: vena profunda", "gen: venae profundae", "acc: venam profundam", "abl: ven\u0101 profund\u0101"]
    },
    {
      heading: "Agreement drill: nervus opticus",
      paragraphs: ["Masculine second-declension endings appear on both the noun and the adjective."],
      bullets: ["nom: nervus opticus", "gen: nervi optici", "acc: nervum opticum", "abl: nervo optico"]
    },
    {
      heading: "Preposition + noun",
      paragraphs: ["Prepositions govern a specific case. In these chapter drills, accusative usually marks movement and ablative marks location."],
      bullets: [
        "Accusative (direction): in venam, sub cutem, ad cor, per os, post operationem",
        "Ablative (location): in ven\u0101, sub cute, in cavitate, cum dolore, sine febre"
      ]
    },
    {
      heading: "Combined clinical terms",
      paragraphs: ["Real medical terms often combine several patterns at once."],
      bullets: [
        "fractura costae dextrae - fracture of the right rib",
        "inflammatio mucosae nasi - inflammation of the nasal mucosa",
        "tumor cerebri malignus - malignant brain tumor",
        "status post infarctum acutum - state after acute infarction",
        "ruptura ligamenti cruciati - rupture of the cruciate ligament",
        "carcinoma pulmonis sinistri - carcinoma of the left lung"
      ]
    }
  ] : [
    {
      heading: "Substant\u00edvum + substant\u00edvum (genit\u00edv)",
      paragraphs: ["Druh\u00e9 substant\u00edvum stoj\u00ed v genit\u00edve a spres\u0148uje, komu alebo \u010domu prv\u00e9 slovo patr\u00ed."],
      bullets: [
        "glandula linguae - \u017e\u013eaza jazyka",
        "fractura costae - zlomenina rebra",
        "caput femoris - hlava stehennej kosti",
        "corpus vertebrae - telo stavca",
        "apex pulmonis - vrchol p\u013e\u00fac",
        "cavitas nasi - dutina nosa",
        "radix dentis - kore\u0148 zuba",
        "collum humeri - krk ramennej kosti"
      ]
    },
    {
      heading: "Sklo\u0148ovanie: glandula linguae",
      paragraphs: ["Men\u00ed sa len hlavn\u00e9 substant\u00edvum. Z\u00e1visl\u00e9 slovo lingua zost\u00e1va v genit\u00edve singul\u00e1ru ako linguae."],
      bullets: ["nom: glandula linguae", "gen: glandulae linguae", "akuz: glandulam linguae", "abl: glandul\u0101 linguae"]
    },
    {
      heading: "Sklo\u0148ovanie: caput femoris",
      paragraphs: ["Neutrum caput men\u00ed kme\u0148 na capit-, k\u00fdm femoris zost\u00e1va ako genit\u00edv singul\u00e1ru."],
      bullets: ["nom: caput femoris", "gen: capitis femoris", "akuz: caput femoris", "abl: capite femoris"]
    },
    {
      heading: "Substant\u00edvum + adjekt\u00edvum (zhoda)",
      paragraphs: ["Adjekt\u00edvum sa mus\u00ed zhodova\u0165 so substant\u00edvom v rode, \u010d\u00edsle a p\u00e1de."],
      bullets: [
        "infarctus acutus - n\u00e1hly infarkt",
        "musculus longus - dlh\u00fd sval",
        "vena profunda - hlbok\u00e1 \u017eila",
        "nervus opticus - zrakov\u00fd nerv",
        "ligamentum latum - \u0161irok\u00fd v\u00e4z",
        "morbus chronicus - chronick\u00e9 ochorenie",
        "corpus humanum - \u013eudsk\u00e9 telo"
      ]
    },
    {
      heading: "Sklo\u0148ovanie: vena profunda",
      paragraphs: ["Obe slov\u00e1 sa menia spolu, preto\u017ee adjekt\u00edvum profunda kop\u00edruje tvar substant\u00edva vena."],
      bullets: ["nom: vena profunda", "gen: venae profundae", "akuz: venam profundam", "abl: ven\u0101 profund\u0101"]
    },
    {
      heading: "Sklo\u0148ovanie: nervus opticus",
      paragraphs: ["Pri maskul\u00ednach II. deklin\u00e1cie sa men\u00ed koncovka substant\u00edva aj adjekt\u00edva naraz."],
      bullets: ["nom: nervus opticus", "gen: nervi optici", "akuz: nervum opticum", "abl: nervo optico"]
    },
    {
      heading: "Predlo\u017eka + substant\u00edvum",
      paragraphs: ["Predlo\u017eky via\u017eu konkr\u00e9tny p\u00e1d. V tomto bloku akuzat\u00edv vyjadruje smer a ablat\u00edv miesto."],
      bullets: [
        "Akuzat\u00edv (kam?): in venam, sub cutem, ad cor, per os, post operationem",
        "Ablat\u00edv (kde?): in ven\u0101, sub cute, in cavitate, cum dolore, sine febre"
      ]
    },
    {
      heading: "Kombinovan\u00e9 klinick\u00e9 term\u00edny",
      paragraphs: ["V re\u00e1lnych medic\u00ednskych term\u00ednoch sa \u010dasto kombinuj\u00fa viacer\u00e9 typy spojenia naraz."],
      bullets: [
        "fractura costae dextrae - zlomenina prav\u00e9ho rebra",
        "inflammatio mucosae nasi - z\u00e1pal sliznice nosa",
        "tumor cerebri malignus - zhubn\u00fd n\u00e1dor mozgu",
        "status post infarctum acutum - stav po ak\u00fatnom infarkte",
        "ruptura ligamenti cruciati - ruptura kr\u00ed\u017eov\u00e9ho v\u00e4zu",
        "carcinoma pulmonis sinistri - karcin\u00f3m \u013eav\u00e9ho p\u013ecneho kr\u00eddla"
      ]
    }
  ];
  const constructionCaseExercises = [
    buildCourseChartExercise({
      title: "glandula linguae",
      prompt: isEnglishTrack ? "Complete the singular forms of glandula linguae." : "Dopl\u0148 singul\u00e1rov\u00e9 tvary spojenia glandula linguae.",
      rows: chartCaseRows([
        { case: "nominative", form: "glandula linguae", meta: isEnglishTrack ? "dictionary form" : "slovn\u00edkov\u00fd tvar" },
        { case: "genitive", form: "glandulae linguae", meta: isEnglishTrack ? "head noun declines" : "sklo\u0148uje sa hlavn\u00e9 substant\u00edvum" },
        { case: "accusative", form: "glandulam linguae", meta: isEnglishTrack ? "accusative singular" : "akuzat\u00edv singul\u00e1ru" },
        { case: "ablative", form: "glandul\u0101 linguae", meta: isEnglishTrack ? "ablative singular" : "ablat\u00edv singul\u00e1ru" }
      ]),
      note: isEnglishTrack ? "Lingua remains in genitive singular as linguae." : "Lingua zost\u00e1va v genit\u00edve singul\u00e1ru ako linguae."
    }),
    buildCourseChartExercise({
      title: "caput femoris",
      prompt: isEnglishTrack ? "Complete the singular forms of caput femoris." : "Dopl\u0148 singul\u00e1rov\u00e9 tvary spojenia caput femoris.",
      rows: chartCaseRows([
        { case: "nominative", form: "caput femoris", meta: isEnglishTrack ? "nominative and accusative match in neuter" : "pri neutre je nominat\u00edv a akuzat\u00edv rovnak\u00fd" },
        { case: "genitive", form: "capitis femoris", meta: isEnglishTrack ? "stem changes to capit-" : "kmen sa men\u00ed na capit-" },
        { case: "accusative", form: "caput femoris", meta: isEnglishTrack ? "same as nominative" : "rovnak\u00e9 ako nominat\u00edv" },
        { case: "ablative", form: "capite femoris", meta: isEnglishTrack ? "ablative singular" : "ablat\u00edv singul\u00e1ru" }
      ]),
      note: isEnglishTrack ? "Watch the stem change caput -> capit- in the oblique cases." : "Sleduj zmenu kme\u0148a caput -> capit- v nepriamych p\u00e1doch."
    }),
    buildCourseChartExercise({
      title: "vena profunda",
      prompt: isEnglishTrack ? "Complete the singular forms of vena profunda." : "Dopl\u0148 singul\u00e1rov\u00e9 tvary spojenia vena profunda.",
      rows: chartCaseRows([
        { case: "nominative", form: "vena profunda", meta: isEnglishTrack ? "agreement in feminine singular" : "zhoda v \u017eenskom rode singul\u00e1ru" },
        { case: "genitive", form: "venae profundae", meta: isEnglishTrack ? "both words take genitive endings" : "obe slov\u00e1 dostan\u00fa genit\u00edvne koncovky" },
        { case: "accusative", form: "venam profundam", meta: isEnglishTrack ? "both words change together" : "obe slov\u00e1 sa menia spolu" },
        { case: "ablative", form: "ven\u0101 profund\u0101", meta: isEnglishTrack ? "ablative singular" : "ablat\u00edv singul\u00e1ru" }
      ]),
      note: isEnglishTrack ? "The adjective must always follow the noun in case, number, and gender." : "Adjekt\u00edvum mus\u00ed v\u017edy nasledova\u0165 substant\u00edvum v p\u00e1de, \u010d\u00edsle a rode."
    }),
    buildCourseChartExercise({
      title: "nervus opticus",
      prompt: isEnglishTrack ? "Complete the singular forms of nervus opticus." : "Dopl\u0148 singul\u00e1rov\u00e9 tvary spojenia nervus opticus.",
      rows: chartCaseRows([
        { case: "nominative", form: "nervus opticus", meta: isEnglishTrack ? "masculine nominative singular" : "maskul\u00ednum v nominat\u00edve singul\u00e1ru" },
        { case: "genitive", form: "nervi optici", meta: isEnglishTrack ? "genitive singular endings -i / -i" : "genit\u00edvne koncovky -i / -i" },
        { case: "accusative", form: "nervum opticum", meta: isEnglishTrack ? "accusative singular endings -um / -um" : "akuzat\u00edvne koncovky -um / -um" },
        { case: "ablative", form: "nervo optico", meta: isEnglishTrack ? "ablative singular endings -o / -o" : "ablat\u00edvne koncovky -o / -o" }
      ]),
      note: isEnglishTrack ? "Second-declension masculine nouns and adjectives often move in parallel." : "Maskul\u00edna II. deklin\u00e1cie sa pri substant\u00edve aj adjekt\u00edve \u010dasto menia paralelne."
    })
  ];
  const constructionMixedExercises = [
    ...[
      {
        title: isEnglishTrack ? "Fill the correct form" : "Dopl\u0148 spr\u00e1vny tvar",
        prompt: "glandula ______ (lingua)",
        answer: "linguae",
        candidates: ["linguae", "lingua", "linguam", "linguarum"],
        explanation: isEnglishTrack ? "The dependent noun stays in genitive singular." : "Z\u00e1visl\u00e9 substant\u00edvum stoj\u00ed v genit\u00edve singul\u00e1ru."
      },
      {
        title: isEnglishTrack ? "Fill the correct form" : "Dopl\u0148 spr\u00e1vny tvar",
        prompt: "fractura ______ (costa)",
        answer: "costae",
        candidates: ["costae", "costam", "costa", "costarum"],
        explanation: isEnglishTrack ? "Fractura takes a dependent genitive." : "Po slove fractura nasleduje z\u00e1visl\u00fd genit\u00edv."
      },
      {
        title: isEnglishTrack ? "Fill the correct form" : "Dopl\u0148 spr\u00e1vny tvar",
        prompt: "vena ______ (profundus)",
        answer: "profunda",
        candidates: ["profunda", "profundam", "profundae", "profundus"],
        explanation: isEnglishTrack ? "The adjective agrees with vena in nominative singular feminine." : "Adjekt\u00edvum sa zhoduje s vena v nominat\u00edve singul\u00e1ru femin\u00edna."
      },
      {
        title: isEnglishTrack ? "Fill the correct form" : "Dopl\u0148 spr\u00e1vny tvar",
        prompt: "nervus ______ (opticus)",
        answer: "opticus",
        candidates: ["opticus", "optici", "opticum", "optica"],
        explanation: isEnglishTrack ? "The adjective agrees with nervus in masculine nominative singular." : "Adjekt\u00edvum sa zhoduje s nervus v maskul\u00edne nominat\u00edvu singul\u00e1ru."
      }
    ].map(item => buildCourseChoiceExercise(item)),
    ...[
      {
        title: isEnglishTrack ? "Translate into Latin" : "Prelo\u017e do latin\u010diny",
        prompt: isEnglishTrack ? "gland of the tongue" : "\u017e\u013eaza jazyka",
        answer: "glandula linguae",
        candidates: ["glandula linguae", "glandula lingua", "lingua glandulae", "glandulam linguae"],
        explanation: isEnglishTrack ? "This is a noun + noun phrase with a dependent genitive." : "Ide o spojenie substant\u00edvum + substant\u00edvum so z\u00e1visl\u00fdm genit\u00edvom."
      },
      {
        title: isEnglishTrack ? "Translate into Latin" : "Prelo\u017e do latin\u010diny",
        prompt: isEnglishTrack ? "deep vein" : "hlbok\u00e1 \u017eila",
        answer: "vena profunda",
        candidates: ["vena profunda", "vena profundam", "vena profundae", "profunda venae"],
        explanation: isEnglishTrack ? "The adjective has to agree with the noun." : "Adjekt\u00edvum sa mus\u00ed zhodova\u0165 so substant\u00edvom."
      },
      {
        title: isEnglishTrack ? "Translate into Latin" : "Prelo\u017e do latin\u010diny",
        prompt: isEnglishTrack ? "into the cavity" : "do dutiny",
        answer: "in cavitatem",
        candidates: ["in cavitatem", "in cavitate", "ad cavitate", "cum cavitate"],
        explanation: isEnglishTrack ? "Motion with in takes the accusative here." : "Pri vyjadren\u00ed smeru via\u017ee predlo\u017eka in akuzat\u00edv."
      },
      {
        title: isEnglishTrack ? "Translate into Latin" : "Prelo\u017e do latin\u010diny",
        prompt: isEnglishTrack ? "in the heart" : "v srdci",
        answer: "in corde",
        candidates: ["in corde", "in cor", "ad cor", "per cor"],
        explanation: isEnglishTrack ? "Location with in takes the ablative here." : "Pri vyjadren\u00ed miesta via\u017ee predlo\u017eka in ablat\u00edv."
      },
      {
        title: isEnglishTrack ? "Translate into Latin" : "Prelo\u017e do latin\u010diny",
        prompt: isEnglishTrack ? "inflammation of the nose" : "z\u00e1pal nosa",
        answer: "inflammatio nasi",
        candidates: ["inflammatio nasi", "inflammatio nasalis", "inflammatio nasum", "inflammationem nasi"],
        explanation: isEnglishTrack ? "The dependent noun goes into genitive singular." : "Z\u00e1visl\u00e9 substant\u00edvum ide do genit\u00edvu singul\u00e1ru."
      },
      {
        title: isEnglishTrack ? "Identify the construction" : "Ur\u010di typ spojenia",
        prompt: "glandula linguae",
        answer: constructionTypeOptions[0],
        candidates: constructionTypeOptions,
        explanation: isEnglishTrack ? "The second noun is in the genitive." : "Druh\u00e9 substant\u00edvum je v genit\u00edve."
      },
      {
        title: isEnglishTrack ? "Identify the construction" : "Ur\u010di typ spojenia",
        prompt: "infarctus acutus",
        answer: constructionTypeOptions[1],
        candidates: constructionTypeOptions,
        explanation: isEnglishTrack ? "The adjective agrees with the noun." : "Adjekt\u00edvum sa zhoduje so substant\u00edvom."
      },
      {
        title: isEnglishTrack ? "Identify the construction" : "Ur\u010di typ spojenia",
        prompt: "in ven\u0101",
        answer: constructionTypeOptions[2],
        candidates: constructionTypeOptions,
        explanation: isEnglishTrack ? "A preposition governs the noun in ablative." : "Predlo\u017eka via\u017ee substant\u00edvum v ablat\u00edve."
      },
      {
        title: isEnglishTrack ? "Identify the construction" : "Ur\u010di typ spojenia",
        prompt: "fractura costae dextrae",
        answer: constructionTypeOptions[3],
        candidates: constructionTypeOptions,
        explanation: isEnglishTrack ? "This phrase combines a dependent genitive and adjective agreement." : "Tento term\u00edn kombinuje z\u00e1visl\u00fd genit\u00edv aj zhodu adjekt\u00edva."
      }
    ].map(item => buildCourseChoiceExercise(item)),
    buildCourseMatchingExercise({
      title: isEnglishTrack ? "Clinical term matching" : "P\u00e1rovanie klinick\u00fdch term\u00ednov",
      prompt: isEnglishTrack ? "Match each combined medical term to its meaning." : "Prira\u010f ka\u017ed\u00fd kombinovan\u00fd medic\u00ednsky term\u00edn k jeho v\u00fdznamu.",
      pairs: [
        {
          left: "fractura costae dextrae",
          right: isEnglishTrack ? "fracture of the right rib" : "zlomenina prav\u00e9ho rebra",
          hint: constructionTypeOptions[3]
        },
        {
          left: "inflammatio mucosae nasi",
          right: isEnglishTrack ? "inflammation of the nasal mucosa" : "z\u00e1pal sliznice nosa",
          hint: constructionTypeOptions[3]
        },
        {
          left: "tumor cerebri malignus",
          right: isEnglishTrack ? "malignant brain tumor" : "zhubn\u00fd n\u00e1dor mozgu",
          hint: constructionTypeOptions[3]
        },
        {
          left: "status post infarctum acutum",
          right: isEnglishTrack ? "state after acute infarction" : "stav po ak\u00fatnom infarkte",
          hint: constructionTypeOptions[3]
        },
        {
          left: "ruptura ligamenti cruciati",
          right: isEnglishTrack ? "rupture of the cruciate ligament" : "ruptura kr\u00ed\u017eov\u00e9ho v\u00e4zu",
          hint: constructionTypeOptions[3]
        },
        {
          left: "carcinoma pulmonis sinistri",
          right: isEnglishTrack ? "carcinoma of the left lung" : "karcin\u00f3m \u013eav\u00fdch p\u013e\u00fac",
          hint: constructionTypeOptions[3]
        }
      ],
      speakTokens: isEnglishTrack
    })
  ];
  const englishFoundationArticle = [
    {
      heading: "Word classes",
      paragraphs: ["In medical Latin, the most commonly used word classes are:"],
      bullets: ["nouns (substantives)", "adjectives"],
      after: "These form the basis of most technical medical terms."
    },
    {
      heading: "Gender (genus)",
      paragraphs: ["Every noun has a grammatical gender:"],
      bullets: ["masculine (m.)", "feminine (f.)", "neuter (n.)"],
      after: "Gender is especially important when adjectives must agree with the noun."
    },
    {
      heading: "Number (numerus)",
      paragraphs: ["Nouns exist in two numbers:"],
      bullets: ["singular", "plural"],
      after: "The form of the word changes according to number."
    },
    {
      heading: "Cases (casus)",
      paragraphs: ["In medical Latin, these cases are used most often:"],
      bullets: ["nominative - the basic dictionary form", "genitive - expresses belonging or relation", "accusative - often used after prepositions", "ablative - used with certain prepositions"],
      after: "These cases are essential for building correct medical terms."
    },
    {
      heading: "Declension",
      paragraphs: ["Nouns are declined according to declension patterns.", "You identify the declension by the ending of the genitive singular."],
      examples: ["vena, ae -> 1st declension", "digitus, i -> 2nd declension"]
    },
    {
      heading: "Word stem",
      paragraphs: ["You obtain the noun stem by removing the ending of the genitive singular."],
      examples: ["vena, ae -> stem: ven-", "digitus, i -> stem: digit-"],
      after: "Case endings are then added to this stem."
    }
  ];
  const slovakFoundationArticle = [
    {
      heading: "Slovn\u00e9 druhy",
      paragraphs: ["V medic\u00ednskej latin\u010dine sa naj\u010dastej\u0161ie pou\u017e\u00edvaj\u00fa:"],
      bullets: ["podstatn\u00e9 men\u00e1 (substant\u00edva)", "pr\u00eddavn\u00e9 men\u00e1 (adjekt\u00edva)"],
      after: "Tieto tvoria z\u00e1klad v\u00e4\u010d\u0161iny odborn\u00fdch term\u00ednov."
    },
    {
      heading: "Rod (genus)",
      paragraphs: ["Ka\u017ed\u00e9 podstatn\u00e9 meno m\u00e1 svoj rod:"],
      bullets: ["maskul\u00ednum (m.) - mu\u017esk\u00fd rod", "femin\u00ednum (f.) - \u017eensk\u00fd rod", "neutrum (n.) - stredn\u00fd rod"],
      after: "Rod je d\u00f4le\u017eit\u00fd najm\u00e4 pri zhode s pr\u00eddavn\u00fdm menom."
    },
    {
      heading: "\u010c\u00edslo (numerus)",
      paragraphs: ["Podstatn\u00e9 men\u00e1 existuj\u00fa v dvoch \u010d\u00edslach:"],
      bullets: ["singul\u00e1r (jednotn\u00e9 \u010d\u00edslo)", "plur\u00e1l (mno\u017en\u00e9 \u010d\u00edslo)"],
      after: "Tvar slova sa men\u00ed pod\u013ea \u010d\u00edsla."
    },
    {
      heading: "P\u00e1dy (casus)",
      paragraphs: ["V medic\u00ednskej latin\u010dine sa naj\u010dastej\u0161ie pou\u017e\u00edvaj\u00fa tieto p\u00e1dy:"],
      bullets: ["nominat\u00edv - z\u00e1kladn\u00fd tvar (slovn\u00edkov\u00fd)", "genit\u00edv - vyjadruje pr\u00edslu\u0161nos\u0165", "akuzat\u00edv - \u010dasto po predlo\u017ek\u00e1ch", "ablat\u00edv - pou\u017e\u00edva sa s niektor\u00fdmi predlo\u017ekami"],
      after: "Tieto p\u00e1dy s\u00fa k\u013e\u00fa\u010dov\u00e9 pre spr\u00e1vne tvorenie odborn\u00fdch term\u00ednov."
    },
    {
      heading: "Deklin\u00e1cia",
      paragraphs: ["Podstatn\u00e9 men\u00e1 sa sklo\u0148uj\u00fa pod\u013ea deklin\u00e1ci\u00ed.", "Deklin\u00e1ciu ur\u010duje koncovka genit\u00edvu singul\u00e1ru."],
      examples: ["vena, ae \u2192 I. deklin\u00e1cia", "digitus, i \u2192 II. deklin\u00e1cia"]
    },
    {
      heading: "Kme\u0148 slova",
      paragraphs: ["Kme\u0148 podstatn\u00e9ho mena z\u00edskame odstr\u00e1nen\u00edm koncovky genit\u00edvu singul\u00e1ru."],
      examples: ["vena, ae \u2192 kme\u0148: ven-", "digitus, i \u2192 kme\u0148: digit-"],
      after: "Na tento kme\u0148 sa potom prip\u00e1jaj\u00fa p\u00e1dov\u00e9 koncovky."
    }
  ];
  const englishPronunciationArticle = [
    {
      heading: "The vowel -i-",
      paragraphs: ["After a consonant and before a vowel, it is pronounced like \"ij\"."],
      examples: ["arteria -> arterija"],
      after: "At the beginning of a word before a vowel, it is pronounced like \"j\".",
      afterExamples: ["iatrogenes -> jatrogenes"]
    },
    {
      heading: "Diphthongs",
      paragraphs: ["ae and oe are pronounced like \"e\"."],
      examples: ["praematurus -> prematurus"]
    },
    {
      heading: "The consonant -c-",
      paragraphs: ["Before e, i, y, ae, and oe, it is pronounced as a soft \"c\"."],
      examples: ["cervix -> cerviks"],
      after: "In other positions, it is pronounced like \"k\".",
      afterExamples: ["corpus -> korpus"]
    },
    {
      heading: "The consonant -s-",
      paragraphs: ["Between two vowels, it is pronounced like \"z\"."],
      examples: ["sclerosis -> sklerozis"]
    },
    {
      heading: "The consonant -x-",
      paragraphs: ["It is usually pronounced like \"ks\"."],
      examples: ["larynx -> larynks"],
      after: "Between vowels, it may also sound like \"gz\".",
      afterExamples: ["exitus -> egzitus"]
    },
    {
      heading: "The group -ti-",
      paragraphs: ["Before a vowel or diphthong, it is pronounced like \"ci\"."],
      examples: ["substantia -> substancia"]
    }
  ];
  const slovakPronunciationArticle = [
    {
      heading: "Samohl\u00e1ska -i-",
      paragraphs: ["Po spoluhl\u00e1ske a pred samohl\u00e1skou sa vyslovuje ako \"ij\"."],
      examples: ["arteria \u2192 arterija"],
      after: "Na za\u010diatku slova pred samohl\u00e1skou sa vyslovuje ako \"j\".",
      afterExamples: ["iatrogenes \u2192 jatrogenes"]
    },
    {
      heading: "Dvojhl\u00e1sky",
      paragraphs: ["ae, oe sa vyslovuj\u00fa ako \"\u00e9\"."],
      examples: ["praematurus \u2192 pr\u00e9maturus"]
    },
    {
      heading: "Spoluhl\u00e1ska -c-",
      paragraphs: ["Pred e, i, y, ae, oe sa vyslovuje ako \"c\" (m\u00e4kk\u00e9)."],
      examples: ["cervix \u2192 cerviks"],
      after: "V ostatn\u00fdch pr\u00edpadoch sa vyslovuje ako \"k\".",
      afterExamples: ["corpus \u2192 korpus"]
    },
    {
      heading: "Spoluhl\u00e1ska -s-",
      paragraphs: ["Medzi dvoma samohl\u00e1skami sa vyslovuje ako \"z\"."],
      examples: ["sclerosis \u2192 sklerozis"]
    },
    {
      heading: "Spoluhl\u00e1ska -x-",
      paragraphs: ["Vyslovuje sa ako \"ks\"."],
      examples: ["larynx \u2192 larynks"],
      after: "Medzi samohl\u00e1skami sa m\u00f4\u017ee vyslovova\u0165 ako \"gz\".",
      afterExamples: ["exitus \u2192 egzitus"]
    },
    {
      heading: "Skupina -ti-",
      paragraphs: ["Pred samohl\u00e1skou alebo dvojhl\u00e1skou sa vyslovuje ako \"ci\"."],
      examples: ["substantia \u2192 substancia"]
    }
  ];

  const lessons = [
    {
      id: "theory-foundations",
      kind: "theory",
      chapter: "Chapter 1.1",
      title: isEnglishTrack ? "Medical Latin basics" : "Z\u00e1klady medic\u00ednskej latin\u010diny",
      subtitle: "",
      focus: isEnglishTrack
        ? ["Word classes", "Gender and number", "Cases", "Declension by genitive singular"]
        : ["Slovné druhy", "Rod a číslo", "Pády", "Deklinácia podľa genitívu singuláru"],
      cards: courseTheoryCards.slice(0, 10),
      articleIntro: "",
      article: isEnglishTrack ? englishFoundationArticle : slovakFoundationArticle,
      exercises: []
    },
    {
      id: "pronunciation-theory",
      kind: "theory",
      chapter: "Chapter 1.2",
      title: isEnglishTrack ? "Pronunciation" : "V\u00fdslovnos\u0165 medic\u00ednskej latin\u010diny",
      subtitle: isEnglishTrack
        ? "Study how medical Latin is read before answering pronunciation questions."
        : "Pred otázkami si preštuduj, ako sa medicínska latinčina číta.",
      focus: ["ae / oe", "c before e, i, y, ae, oe", "qu, ph, th, rh"],
      cards: pronunciation.slice(0, 12).map(row => ({
        label: row.pattern || row.topic,
        title: row.example_latin,
        body: isEnglishTrack
          ? `${row.pronunciation_sk || ""}${row.example_pronounced ? ` | ${row.example_pronounced}` : ""}`
          : (row.example_pronounced || row.pattern || "")
      })),
      articleIntro: isEnglishTrack
        ? "Before studying terminology, it helps to understand the main pronunciation rules. Medical Latin is read quite consistently, but several patterns are important to learn early."
        : "Pred \u0161t\u00fadiom terminol\u00f3gie je potrebn\u00e9 porozumie\u0165 z\u00e1kladn\u00fdm pravidl\u00e1m v\u00fdslovnosti. Latinsk\u00e9 slov\u00e1 sa s\u00edce \u010d\u00edtaj\u00fa podobne ako slovensk\u00e9, ale existuje nieko\u013eko d\u00f4le\u017eit\u00fdch odli\u0161nost\u00ed.",
      article: isEnglishTrack ? englishPronunciationArticle : slovakPronunciationArticle,
      exercises: []
    },
    {
      id: "declension-theory",
      kind: "theory",
      chapter: "Chapter 2.1",
      title: isEnglishTrack ? "1st declension forms" : "Tvary 1. deklin\u00e1cie",
      subtitle: isEnglishTrack ? "Study the paradigm before filling any charts." : "Najprv si pre\u010d\u00edtaj paradigmu, a\u017e potom dop\u013a\u0148aj tabu\u013eky.",
      focus: isEnglishTrack
        ? ["Nominative: vena", "Genitive: venae", "Accusative: venam", "Ablative: vena"]
        : ["Nominat\u00edv: vena", "Genit\u00edv: venae", "Akuzat\u00edv: venam", "Ablat\u00edv: vena"],
      cards: declension.slice(0, 16).map(row => ({
        label: `${getCourseNumberLabel(row.number)} ${getCourseCaseLabel(row.case)}`,
        title: row.form,
        body: getCourseDeclensionMeta(row)
      })),
      chartRows: declension
        .filter(row => row.example_word === "vena")
        .map(row => ({
          number: row.number,
          numberLabel: getCourseNumberLabel(row.number),
          case: row.case,
          caseLabel: getCourseCaseLabel(row.case),
          form: row.form,
          meta: getCourseDeclensionMeta(row)
        })),
      exercises: []
    },
    {
      id: "declension-chart-test",
      kind: "quiz",
      chapter: "Chapter 2.2",
      title: isEnglishTrack ? "Test: declension chart" : "Test: deklina\u010dn\u00e1 tabu\u013eka",
      subtitle: isEnglishTrack ? "Fill the forms after studying the paradigm." : "Dopl\u0148 tvary po pre\u010d\u00edtan\u00ed paradigmy.",
      focus: isEnglishTrack ? ["Drag forms", "Case recognition", "Singular and plural"] : ["Doplnenie tvarov", "Rozpoznanie p\u00e1dov", "Singul\u00e1r a plur\u00e1l"],
      cards: [],
      exercises: [
        buildCourseChartExercise({
          title: "Vena paradigm",
          prompt: isEnglishTrack ? "Drag the correct Latin form into each case slot." : "Potiahni spr\u00e1vny latinsk\u00fd tvar do p\u00e1dovej tabu\u013eky.",
          rows: declension
            .filter(row => row.example_word === "vena" && row.number === "singular")
            .map(row => ({ label: `${getCourseNumberLabel(row.number)} ${getCourseCaseLabel(row.case)}`, answer: row.form, meta: getCourseDeclensionMeta(row) })),
          note: isEnglishTrack ? "The genitive singular ending -ae identifies the 1st declension." : "Koncovka genit\u00edvu singul\u00e1ru -ae ozna\u010duje 1. deklin\u00e1ciu."
        }),
        buildCourseChartExercise({
          title: isEnglishTrack ? "Plural endings" : "Koncovky plur\u00e1lu",
          prompt: isEnglishTrack ? "Complete the plural forms of vena." : "Dopl\u0148 plur\u00e1lov\u00e9 tvary slova vena.",
          rows: declension
            .filter(row => row.example_word === "vena" && row.number === "plural")
            .map(row => ({ label: `${getCourseNumberLabel(row.number)} ${getCourseCaseLabel(row.case)}`, answer: row.form, meta: getCourseDeclensionMeta(row) })),
          note: isEnglishTrack ? "Medical terminology often needs nominative, genitive, accusative, and ablative." : "V terminol\u00f3gii sa \u010dasto pou\u017e\u00edva nominat\u00edv, genit\u00edv, akuzat\u00edv a ablat\u00edv."
        }),
        buildCourseMatchingExercise({
          title: "Dictionary forms",
          prompt: isEnglishTrack ? "Match the Latin dictionary form to its English meaning." : "Prira\u010f latinsk\u00fd slovn\u00edkov\u00fd tvar k slovensk\u00e9mu v\u00fdznamu.",
          pairs: pickCourseItems(targetNouns.filter(term => term.genitive && getCourseTargetValue(term)), 5).map(term => ({
            left: `${term.latin}, ${term.genitive}`,
            right: getCourseTargetValue(term),
            hint: term.genitive
          })),
          speakTokens: isEnglishTrack
        })
      ]
    },
    {
      id: "unit-one-words-theory",
      kind: "theory",
      chapter: "Chapter 3.1",
      title: isEnglishTrack ? "1st declension words" : "Slov\u00e1 1. deklin\u00e1cie",
      subtitle: isEnglishTrack
        ? "Read the chapter vocabulary from latin_units.csv before training English recall."
        : "Prejdi si slovnú zásobu z latin_units.csv pred tréningom slovenskej terminológie.",
      focus: isEnglishTrack ? ["Latin + genitive", "English"] : ["Latinsk\u00fd tvar + genit\u00edv", "Sloven\u010dina"],
      cards: buildStudyCards(targetCourseTerms),
      showAllCards: true,
      exercises: []
    },
    {
      id: "unit-one-words-sk-en",
      kind: "quiz",
      chapter: "Chapter 3.2",
      title: `${trainPrefix}: ${latinToTargetLabel}`,
      subtitle: isEnglishTrack
        ? "Train the chapter words against English meanings."
        : "Precvičuj latinské slová proti slovenským významom.",
      focus: isEnglishTrack ? [latinToTargetLabel, "Multiple choice", "10 questions"] : [latinToTargetLabel, "Viac mo\u017enost\u00ed", "10 ot\u00e1zok"],
      cards: [],
      exercises: buildChoiceExercisesForTerms(chapter32Terms)
    },
    {
      id: "unit-one-words-de-match",
      kind: "quiz",
      chapter: "Chapter 3.3",
      title: isEnglishTrack ? "Train: English matching" : "Tréning: slovenské párovanie",
      subtitle: isEnglishTrack
        ? "Match 10 chapter terms with their translations."
        : "Spoj 10 slov z kapitoly s ich prekladmi.",
      cards: [],
      focus: isEnglishTrack ? ["Latin -> English", "Matching", "10 word translations"] : ["Latin\u010dina -> Sloven\u010dina", "P\u00e1rovanie", "10 prekladov slov"],
      exercises: [
        buildCourseMatchingExercise({
          title: isEnglishTrack ? "Chapter 3.3 matching" : "P\u00e1rovanie kapitoly 3.3",
          prompt: isEnglishTrack ? "Match the 10 selected meanings to the correct Latin terms." : "Spoj 10 vybran\u00fdch slovensk\u00fdch v\u00fdznamov so spr\u00e1vnymi latinsk\u00fdmi term\u00ednmi.",
          pairs: chapter33Terms.map(term => ({
            left: term.latin,
            right: getCourseTargetValue(term),
            hint: term.genitive
          })),
          speakTokens: isEnglishTrack
        })
      ]
    },
    {
      id: "construction-theory",
      kind: "theory",
      chapter: "Chapter 4.1",
      title: isEnglishTrack ? "Medical term patterns" : "Typy medic\u00ednskych term\u00ednov",
      subtitle: isEnglishTrack ? "Study pure training examples for noun + noun, noun + adjective, preposition + noun, and mixed clinical phrases." : "Prejdi si \u010dist\u00e9 tr\u00e9ningov\u00e9 pr\u00edklady pre substant\u00edvum + substant\u00edvum, substant\u00edvum + adjekt\u00edvum, predlo\u017eka + substant\u00edvum a kombinovan\u00e9 term\u00edny.",
      focus: isEnglishTrack ? ["Dependent genitive", "Adjective agreement", "Accusative vs. ablative", "Mixed clinical phrases"] : ["Z\u00e1visl\u00fd genit\u00edv", "Zhoda adjekt\u00edva", "Akuzat\u00edv verzus ablat\u00edv", "Kombinovan\u00e9 klinick\u00e9 term\u00edny"],
      cards: [],
      articleIntro: isEnglishTrack
        ? "This chapter collects the exact training patterns you will need in drills: two nouns with a dependent genitive, noun-adjective agreement, preposition phrases, and real combined medical terms."
        : "V tejto kapitole s\u00fa presne tie typy spojenia, ktor\u00e9 bude\u0161 potom rie\u0161i\u0165 v tr\u00e9ningu: dve substant\u00edva so z\u00e1visl\u00fdm genit\u00edvom, zhoda adjekt\u00edva, predlo\u017ekov\u00e9 spojenia a re\u00e1lne kombinovan\u00e9 medic\u00ednske term\u00edny.",
      article: constructionTheoryArticle,
      exercises: []
    },
    {
      id: "construction-test",
      kind: "quiz",
      chapter: "Chapter 4.2",
      title: isEnglishTrack ? "Test: case patterns" : "Test: p\u00e1dov\u00e9 vzory",
      subtitle: isEnglishTrack ? "Train the four key cases on full Latin phrases before moving to mixed tasks." : "Precvi\u010d si \u0161tyri hlavn\u00e9 p\u00e1dy na cel\u00fdch latinsk\u00fdch spojeniach, k\u00fdm p\u00f4jde\u0161 na zmie\u0161an\u00fd tr\u00e9ning.",
      focus: isEnglishTrack ? ["4 cases", "Noun + noun", "Noun + adjective", "Whole phrase forms"] : ["4 p\u00e1dy", "Substant\u00edvum + substant\u00edvum", "Substant\u00edvum + adjekt\u00edvum", "Tvary cel\u00fdch spojen\u00ed"],
      cards: [],
      exercises: constructionCaseExercises
    },
    {
      id: "construction-mixed-test",
      kind: "quiz",
      chapter: "Chapter 4.3",
      title: isEnglishTrack ? "Test: mixed term building" : "Test: zmie\u0161an\u00e1 tvorba term\u00ednov",
      subtitle: isEnglishTrack ? "Fill forms, translate into Latin, identify the construction type, and match clinical phrases." : "Dop\u013a\u0148 tvary, prekladaj do latin\u010diny, ur\u010duj typ spojenia a p\u00e1ruj klinick\u00e9 term\u00edny.",
      focus: isEnglishTrack ? ["Fill the ending", "Translate to Latin", "Identify the pattern", "Clinical matching"] : ["Doplnenie koncovky", "Preklad do latin\u010diny", "Ur\u010denie typu spojenia", "Klinick\u00e9 p\u00e1rovanie"],
      cards: [],
      exercises: constructionMixedExercises
    },
    {
      id: "clinic-sprint",
      kind: "quiz",
      chapter: "Chapter 5.1",
      title: isEnglishTrack ? "Review: Latin - English sprint" : "Opakovanie: Latin\u010dina - Sloven\u010dina",
      subtitle: isEnglishTrack ? "List of all chapter terms with an option to generate a full test." : "Zoznam v\u0161etk\u00fdch pojmov kapitoly s mo\u017enos\u0165ou vygenerova\u0165 kompletn\u00fd test.",
      focus: isEnglishTrack ? ["All chapter terms", "Full chapter test", "Latin -> English"] : ["V\u0161etky pojmy kapitoly", "Kompletn\u00fd test kapitoly", "Latin\u010dina -> Sloven\u010dina"],
      cards: buildStudyCards(targetCourseTerms),
      showAllCards: true,
      exercises: [],
      generatorCtaLabel: isEnglishTrack ? "Generate full chapter test" : "Vygenerova\u0165 kompletn\u00fd test kapitoly",
      generateExercises: () => buildChoiceExercisesForTerms(targetCourseTerms)
    }
  ];

  lessons.forEach(lesson => {
    lesson.cards = lesson.cards.filter(card => card && (card.title || card.body));
    lesson.exercises = (lesson.exercises || []).filter(ex => ex && (ex.type !== "choice" || (ex.answer && ex.options.length >= 2)));
  });
  return lessons;
}

async function ensureLatinCourseLoaded(){
  if(latinCourseState.loaded) return latinCourseState;
  if(latinCourseState.loadPromise) return latinCourseState.loadPromise;
  latinCourseState.loadPromise = (async ()=>{
    await ensureMedicalDatasetsLoaded([LATIN_DATASET_KEY]);
    latinCourseState.unitOneTerms = getLatinCourseUnitOneTerms();
    const [
      overview,
      theory,
      pronunciation,
      declension,
      nounNoun,
      nounAdjective,
      preposition
    ] = await Promise.all([
      loadLatinCourseTable("terminology/latin/course/course_backbone_overview.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_theory_backbone.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_pronunciation_backbone.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_declension_I_paradigms.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_noun_plus_noun_paradigm.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_noun_plus_adjective_paradigm.csv"),
      loadLatinCourseTable("terminology/latin/course/lesson1_preposition_paradigm.csv")
    ]);
    latinCourseState.courseTables = { overview, theory, pronunciation, declension, nounNoun, nounAdjective, preposition };
    latinCourseState.loaded = true;
    return latinCourseState;
  })();
  return latinCourseState.loadPromise;
}

function renderLatinCourseLessonList(){
  const list = document.getElementById("course-lesson-list");
  if(!list) return;
  const progress = loadLatinCourseProgress();
  list.innerHTML = latinCourseState.lessons.map((lesson, index) => {
    const unlocked = isCourseLessonUnlocked(index);
    const active = lesson.id === latinCourseState.activeLessonId;
    const done = !!progress.completed[lesson.id];
    const score = progress.scores[lesson.id];
    const scoreText = score && score.total ? `${Math.round((score.correct / score.total) * 100)}%` : "";
    return `
      <button type="button" class="course-lesson-node${active ? " is-active" : ""}${done ? " is-done" : ""}" data-course-lesson="${escapeHTML(lesson.id)}" ${unlocked ? "" : "disabled"}>
        <span class="course-node-index">${done ? "OK" : unlocked ? index + 1 : "L"}</span>
        <span class="course-node-copy">
          <span>${escapeHTML(lesson.title)}</span>
          <small>${escapeHTML(lesson.chapter)}${scoreText ? ` | ${escapeHTML(scoreText)}` : ""}</small>
        </span>
      </button>
    `;
  }).join("");
}

function renderLatinCourseCatalog(){
  const list = document.getElementById("course-catalog-list");
  if(!list) return;
  const latinCourseCards = LATIN_COURSE_DEFINITIONS.map(course => `
    <button type="button" class="course-track-card" data-course-open="${escapeHTML(course.id)}">
      <span class="course-kicker">${escapeHTML(course.targetLabel)}</span>
      <strong>${escapeHTML(courseText(course.title))}</strong>
      <small>${escapeHTML(courseText(course.subtitle))}</small>
    </button>
  `).join("");
  list.innerHTML = latinCourseCards;
}

function showLatinCourseCatalog(){
  latinCourseState.activeCourseId = "";
  latinCourseState.activeLessonId = "";
  latinCourseState.lessons = [];
  latinCourseState.activeExerciseIndex = 0;
  latinCourseState.checked = false;
  latinCourseState.correctInSession = 0;
  latinCourseState.attemptedInSession = 0;
  document.getElementById("course-catalog")?.classList.remove("hidden");
  document.getElementById("course-shell")?.classList.add("hidden");
  renderLatinCourseCatalog();
}

function selectLatinCourse(courseId){
  const cfg = getLatinCourseDefinition(courseId);
  latinCourseState.activeCourseId = cfg.id;
  latinCourseState.lessons = buildLatinCourseLessons();
  const progress = loadLatinCourseProgress();
  const firstOpen = latinCourseState.lessons.find((lesson, index) => isCourseLessonUnlocked(index) && !progress.completed[lesson.id])
    || latinCourseState.lessons.find((lesson, index) => isCourseLessonUnlocked(index))
    || latinCourseState.lessons[0];
  latinCourseState.activeLessonId = firstOpen ? firstOpen.id : "";
  latinCourseState.activeExerciseIndex = 0;
  latinCourseState.checked = false;
  latinCourseState.correctInSession = 0;
  latinCourseState.attemptedInSession = 0;
  latinCourseState.selectedDragToken = "";
  document.getElementById("course-catalog")?.classList.add("hidden");
  const shell = document.getElementById("course-shell");
  shell?.classList.remove("hidden");
  shell?.classList.remove("show-map");
  renderLatinCourseUI();
}

function renderLatinCourseChart(){
  const chart = document.getElementById("course-chart");
  if(!chart) return;
  const terms = latinCourseState.unitOneTerms;
  const counts = [
    { label: tOr("latin_pos_noun", "Nouns"), value: terms.filter(t => /noun/i.test(t.partOfSpeech)).length },
    { label: tOr("latin_pos_adjective", "Adjectives"), value: terms.filter(t => /adjective/i.test(t.partOfSpeech)).length },
    { label: tOr("latin_pos_preposition", "Prepositions"), value: terms.filter(t => /preposition/i.test(t.partOfSpeech)).length },
    { label: tOr("latin_pos_conjunction", "Conjunctions"), value: terms.filter(t => /conjunction/i.test(t.partOfSpeech)).length }
  ].filter(item => item.value > 0);
  const max = Math.max(1, ...counts.map(item => item.value));
  const fem = terms.filter(t => /feminine/i.test(t.gender)).length;
  const masc = terms.filter(t => /masculine/i.test(t.gender)).length;
  const coverage = [
    { label: "SK", value: terms.filter(t => t.slovak).length },
    { label: "EN", value: terms.filter(t => t.english).length },
    { label: "DE", value: terms.filter(t => t.german).length }
  ];
  chart.innerHTML = `
    <div class="course-bars">
      ${counts.map(item => `
        <div class="course-bar-row">
          <span>${escapeHTML(item.label)}</span>
          <div class="course-bar-track"><i style="width:${Math.max(6, Math.round((item.value / max) * 100))}%"></i></div>
          <strong>${item.value}</strong>
        </div>
      `).join("")}
    </div>
    <div class="course-mini-grid">
      <div><span>f.</span><strong>${fem}</strong></div>
      <div><span>m.</span><strong>${masc}</strong></div>
      <div><span>terms</span><strong>${terms.length}</strong></div>
    </div>
    <div class="course-coverage">
      ${coverage.map(item => `<span style="--v:${terms.length ? Math.round((item.value / terms.length) * 100) : 0}%">${escapeHTML(item.label)} ${item.value}</span>`).join("")}
    </div>
  `;
}

function renderLatinCourseFocus(lesson){
  const list = document.getElementById("course-focus-list");
  if(!list) return;
  const focus = lesson && Array.isArray(lesson.focus) ? lesson.focus : [];
  list.innerHTML = focus.map(item => `<span>${escapeHTML(item)}</span>`).join("");
}

function renderCourseTheoryArticle(lesson){
  const sections = Array.isArray(lesson && lesson.article) ? lesson.article : [];
  return `
    <article class="course-theory-article">
      ${sections.map(section => `
        <section class="course-theory-section">
          <h5>${escapeHTML(section.heading || "")}</h5>
          ${(section.paragraphs || []).map(text => `<p>${escapeHTML(text)}</p>`).join("")}
          ${section.bullets && section.bullets.length ? `
            <ul>
              ${section.bullets.map(item => `<li>${escapeHTML(item)}</li>`).join("")}
            </ul>
          ` : ""}
          ${section.examples && section.examples.length ? `
            <div class="course-theory-examples">
              ${section.examples.map(item => `<span>${escapeHTML(item)}</span>`).join("")}
            </div>
          ` : ""}
          ${section.after ? `<p>${escapeHTML(section.after)}</p>` : ""}
          ${section.afterExamples && section.afterExamples.length ? `
            <div class="course-theory-examples">
              ${section.afterExamples.map(item => `<span>${escapeHTML(item)}</span>`).join("")}
            </div>
          ` : ""}
        </section>
      `).join("")}
    </article>
  `;
}

function renderCourseDeclensionTheoryChart(lesson){
  const rows = Array.isArray(lesson && lesson.chartRows) ? lesson.chartRows : [];
  const order = ["nominative", "genitive", "accusative", "ablative"];
  const byCase = new Map();
  rows.forEach(row => {
    const caseKey = courseText(row.case).toLowerCase();
    if(!byCase.has(caseKey)) byCase.set(caseKey, {});
    const bucket = byCase.get(caseKey);
    const numberKey = courseText(row.number).toLowerCase();
    bucket[numberKey] = row;
  });
  const cases = order.filter(caseKey => byCase.has(caseKey));
  return `
    <div class="course-paradigm-chart" role="table" aria-label="${escapeHTML(lesson.title)}">
      <div class="course-paradigm-row course-paradigm-head" role="row">
        <div role="columnheader">${escapeHTML(isLatinCourseTargetEnglish() ? "Case" : "P\u00e1d")}</div>
        <div role="columnheader">${escapeHTML(isLatinCourseTargetEnglish() ? "Singular" : "Singul\u00e1r")}</div>
        <div role="columnheader">${escapeHTML(isLatinCourseTargetEnglish() ? "Plural" : "Plur\u00e1l")}</div>
      </div>
      ${cases.map(caseKey => {
        const bucket = byCase.get(caseKey) || {};
        const singular = bucket.singular || {};
        const plural = bucket.plural || {};
        const label = singular.caseLabel || plural.caseLabel || caseKey;
        return `
          <div class="course-paradigm-row" role="row">
            <div class="course-paradigm-case" role="rowheader">${escapeHTML(label)}</div>
            <div role="cell">
              <strong>${escapeHTML(singular.form || "")}</strong>
              ${singular.meta ? `<small>${escapeHTML(singular.meta)}</small>` : ""}
            </div>
            <div role="cell">
              <strong>${escapeHTML(plural.form || "")}</strong>
              ${plural.meta ? `<small>${escapeHTML(plural.meta)}</small>` : ""}
            </div>
          </div>
        `;
      }).join("")}
    </div>
  `;
}

function renderLatinCourseLessonContent(lesson){
  const wrap = document.getElementById("course-lesson-content");
  if(!wrap) return;
  if(!lesson){
    wrap.innerHTML = `<p class="muted">${escapeHTML(tOr("feature_load_failed", "Failed to load this section."))}</p>`;
    return;
  }
  const cards = Array.isArray(lesson.cards)
    ? (lesson.showAllCards ? lesson.cards : lesson.cards.slice(0, 8))
    : [];
  const supportsPartOfSpeechFilter = lesson.showAllCards && cards.some(card => courseText(card && card.partOfSpeech));
  const partOfSpeechValues = supportsPartOfSpeechFilter
    ? [...new Set(cards.map(card => courseText(card && card.partOfSpeech)).filter(Boolean))]
        .sort((a, b) => getLocalizedPartOfSpeechLabel(a).localeCompare(getLocalizedPartOfSpeechLabel(b), undefined, { sensitivity: "base" }))
    : [];
  const requestedPartOfSpeechFilter = supportsPartOfSpeechFilter ? latinCourseState.studyCardPartOfSpeechFilter || "all" : "all";
  const partOfSpeechFilter = supportsPartOfSpeechFilter && requestedPartOfSpeechFilter !== "all" && !partOfSpeechValues.includes(requestedPartOfSpeechFilter)
    ? "all"
    : requestedPartOfSpeechFilter;
  if(partOfSpeechFilter !== requestedPartOfSpeechFilter){
    latinCourseState.studyCardPartOfSpeechFilter = partOfSpeechFilter;
  }
  const visibleCards = supportsPartOfSpeechFilter && partOfSpeechFilter !== "all"
    ? cards.filter(card => courseText(card && card.partOfSpeech) === partOfSpeechFilter)
    : cards;
  const colorIntensity = normalizeCourseColorIntensity(latinCourseState.studyCardColorIntensity);
  if(colorIntensity !== latinCourseState.studyCardColorIntensity){
    latinCourseState.studyCardColorIntensity = colorIntensity;
  }
  const toolbarHtml = supportsPartOfSpeechFilter ? `
      <div class="course-card-toolbar">
        <div class="course-card-filter">
          <label for="course-card-pos-filter">${escapeHTML(tOr("courses_show_only", "Show only"))}</label>
          <select id="course-card-pos-filter">
            <option value="all"${partOfSpeechFilter === "all" ? " selected" : ""}>${escapeHTML(tOr("courses_all_parts_of_speech", "All parts of speech"))}</option>
            ${partOfSpeechValues.map(value => `<option value="${escapeHTML(value)}"${partOfSpeechFilter === value ? " selected" : ""}>${escapeHTML(getLocalizedPartOfSpeechLabel(value))}</option>`).join("")}
          </select>
        </div>
        <label class="course-card-toggle">
          <input type="checkbox" id="course-card-coloring"${latinCourseState.studyCardColoringEnabled ? " checked" : ""} />
          <span>${escapeHTML(tOr("courses_color_by_part_of_speech", "Color by part of speech"))}</span>
        </label>
        <div class="course-card-range">
          <label for="course-card-color-intensity">${escapeHTML(tOr("courses_color_intensity", "Color intensity"))}</label>
          <div class="course-card-range-control">
            <input type="range" id="course-card-color-intensity" min="1" max="3" step="1" value="${colorIntensity}"${latinCourseState.studyCardColoringEnabled ? "" : " disabled"} />
            <strong>${escapeHTML(getCourseColorIntensityLabel(colorIntensity))}</strong>
          </div>
        </div>
      </div>
    ` : "";
  const studyBody = Array.isArray(lesson.article) && lesson.article.length
    ? renderCourseTheoryArticle(lesson)
    : Array.isArray(lesson.chartRows) && lesson.chartRows.length
      ? renderCourseDeclensionTheoryChart(lesson)
      : `
      ${toolbarHtml}
      <div class="course-card-grid${latinCourseState.studyCardColoringEnabled ? " is-pos-coloring" : ""}" data-color-intensity="${colorIntensity}">
        ${visibleCards.map(card => `
          <article class="course-study-card" data-course-pos="${escapeHTML(card.partOfSpeechKey || getCoursePartOfSpeechKey(card.partOfSpeech))}">
            ${card.label ? `<span>${escapeHTML(card.label)}</span>` : ""}
            <strong>${escapeHTML(card.title || "")}</strong>
            <p>${escapeHTML(card.body || "")}</p>
          </article>
        `).join("")}
      </div>
    `;
  const subtitle = lesson.articleIntro || lesson.subtitle || "";
  const actionHtml = lesson.generateExercises ? `
    <div class="course-content-actions">
      <button type="button" class="primary" data-course-generate="${escapeHTML(lesson.id)}">${escapeHTML(lesson.generatorCtaLabel || getCourseUiText("Generate full chapter test", "Vygenerovať kompletný test kapitoly"))}</button>
    </div>
  ` : "";
  wrap.innerHTML = `
    <div class="course-content-head">
      <div class="course-section-title-row">
        <div>
          <h4>${escapeHTML(lesson.title)}</h4>
        </div>
      </div>
      ${subtitle ? `<p>${escapeHTML(subtitle)}</p>` : ""}
    </div>
    ${studyBody}
    ${actionHtml}
  `;
  wrap.querySelectorAll("[data-course-generate]").forEach(btn => {
    btn.addEventListener("click", ()=> generateLatinCourseLessonExercises(btn.getAttribute("data-course-generate") || "", { scrollToDrill: true }));
  });
}

function courseSpeakButton(text){
  const value = courseText(text);
  if(!value) return "";
  const label = escapeHTML(tOr("courses_read_button", "Read aloud"));
  return `
    <button type="button" class="course-icon-btn course-speak-btn" data-course-speak="${escapeHTML(value)}" aria-label="${label}" title="${label}">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm12.5-1.5-1.4 1.4A4 4 0 0 1 16 12a4 4 0 0 1-.9 2.5l1.4 1.4A6 6 0 0 0 18 12a6 6 0 0 0-1.5-4.5zm2.8-2.8-1.4 1.4A9 9 0 0 1 20 12a9 9 0 0 1-2.1 5.9l1.4 1.4A11 11 0 0 0 22 12a11 11 0 0 0-2.7-7.3z"/></svg>
    </button>
  `;
}

function renderCourseChoiceExercise(exercise){
  return `
    <div class="course-question">
      <div class="course-quiz-prompt">
        <p>${escapeHTML(exercise.prompt)}</p>
        ${exercise.speakPrompt ? courseSpeakButton(exercise.prompt) : ""}
      </div>
      <div class="course-choice-grid">
        ${exercise.options.map(option => `
          <div class="course-choice-option">
            <button type="button" class="course-choice" data-course-choice="${escapeHTML(option)}">${escapeHTML(option)}</button>
            ${exercise.speakOptions ? courseSpeakButton(option) : ""}
          </div>
        `).join("")}
      </div>
      ${exercise.explanation ? `<small>${escapeHTML(exercise.explanation)}</small>` : ""}
    </div>
  `;
}

function renderCourseDragTokens(tokens, speakTokens = false){
  return `
    <div class="course-token-bank">
      ${tokens.map(token => `
        <div class="course-token-wrap">
          <button type="button" class="course-token" draggable="true" data-course-token="${escapeHTML(token)}">${escapeHTML(token)}</button>
          ${speakTokens ? courseSpeakButton(token) : ""}
        </div>
      `).join("")}
    </div>
  `;
}

function renderCourseChartExercise(exercise){
  return `
    <div class="course-question">
      <div class="course-quiz-prompt">
        <p>${escapeHTML(exercise.prompt)}</p>
        ${exercise.speakPrompt ? courseSpeakButton(exercise.prompt) : ""}
      </div>
      <div class="course-chart-match">
        <div class="course-chart-fill">
          ${exercise.rows.map((row, index) => `
            <div class="course-chart-row">
              <span>${escapeHTML(row.label)}</span>
              <button type="button" class="course-dropzone" data-course-drop="${index}" data-answer="${escapeHTML(row.answer)}">${escapeHTML(tOr("courses_drop_here", "Drop here"))}</button>
              <small>${escapeHTML(row.meta || "")}</small>
            </div>
          `).join("")}
        </div>
        <div class="course-match-options">
          ${renderCourseDragTokens(exercise.tokens, !!exercise.speakTokens)}
        </div>
      </div>
      ${exercise.note ? `<small>${escapeHTML(exercise.note)}</small>` : ""}
    </div>
  `;
}

function renderCourseMatchExercise(exercise){
  return `
    <div class="course-question">
      <div class="course-quiz-prompt">
        <p>${escapeHTML(exercise.prompt)}</p>
        ${exercise.speakPrompt ? courseSpeakButton(exercise.prompt) : ""}
      </div>
      <div class="course-match-board">
        <div class="course-match-grid">
          ${exercise.pairs.map((pair, index) => `
            <div class="course-match-row">
              <div>
                <strong>${escapeHTML(pair.left)}</strong>
                ${pair.hint ? `<small>${escapeHTML(pair.hint)}</small>` : ""}
              </div>
              <button type="button" class="course-dropzone" data-course-drop="${index}" data-answer="${escapeHTML(pair.right)}">${escapeHTML(tOr("courses_drop_here", "Drop here"))}</button>
            </div>
          `).join("")}
        </div>
        <div class="course-match-options">
          ${renderCourseDragTokens(exercise.tokens, !!exercise.speakTokens)}
        </div>
      </div>
    </div>
  `;
}

function renderCourseListeningMatchExercise(exercise){
  return `
    <div class="course-question">
      <div class="course-quiz-prompt">
        <p>${escapeHTML(exercise.prompt)}</p>
      </div>
      <div class="course-listen-match">
        <div class="course-listen-column">
          ${exercise.pairs.map((pair, index) => `
            <div class="course-listen-row">
              <div>
                <strong>${escapeHTML(pair.left)}</strong>
                ${pair.hint ? `<small>${escapeHTML(pair.hint)}</small>` : ""}
              </div>
              <button type="button" class="course-dropzone" data-course-drop="${index}" data-answer="${escapeHTML(pair.answer)}">${escapeHTML(tOr("courses_drop_here", "Drop here"))}</button>
            </div>
          `).join("")}
        </div>
        <div class="course-listen-bank">
          ${exercise.tokens.map(token => `
            <button type="button" class="course-listen-token" draggable="true" data-course-token="${escapeHTML(token.answer)}" data-course-speak="${escapeHTML(token.audio)}" aria-label="${escapeHTML(tOr("courses_read_button", "Read aloud"))}" title="${escapeHTML(tOr("courses_read_button", "Read aloud"))}">
              <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4zm12.5-1.5-1.4 1.4A4 4 0 0 1 16 12a4 4 0 0 1-.9 2.5l1.4 1.4A6 6 0 0 0 18 12a6 6 0 0 0-1.5-4.5zm2.8-2.8-1.4 1.4A9 9 0 0 1 20 12a9 9 0 0 1-2.1 5.9l1.4 1.4A11 11 0 0 0 22 12a11 11 0 0 0-2.7-7.3z"/></svg>
            </button>
          `).join("")}
        </div>
      </div>
    </div>
  `;
}

function bindCourseExerciseInteractions(){
  const exerciseEl = document.getElementById("course-exercise");
  if(!exerciseEl) return;
  exerciseEl.querySelectorAll("[data-course-speak]").forEach(btn => {
    btn.addEventListener("click", event => {
      event.preventDefault();
      event.stopPropagation();
      speakCourseTextValue(btn.getAttribute("data-course-speak") || "");
    });
  });
  exerciseEl.querySelectorAll("[data-course-choice]").forEach(btn => {
    btn.addEventListener("click", ()=>{
      if(latinCourseState.checked) return;
      exerciseEl.querySelectorAll("[data-course-choice]").forEach(other => other.classList.remove("is-selected"));
      btn.classList.add("is-selected");
    });
  });
  exerciseEl.querySelectorAll("[data-course-token]").forEach(token => {
    token.addEventListener("dragstart", event => {
      event.dataTransfer.setData("text/plain", token.getAttribute("data-course-token") || "");
    });
    token.addEventListener("click", ()=>{
      if(latinCourseState.checked) return;
      latinCourseState.selectedDragToken = token.getAttribute("data-course-token") || "";
      exerciseEl.querySelectorAll("[data-course-token]").forEach(other => other.classList.remove("is-selected"));
      token.classList.add("is-selected");
    });
  });
  exerciseEl.querySelectorAll("[data-course-drop]").forEach(zone => {
    zone.addEventListener("dragover", event => event.preventDefault());
    zone.addEventListener("drop", event => {
      event.preventDefault();
      if(latinCourseState.checked) return;
      const value = event.dataTransfer.getData("text/plain");
      setCourseDropzoneValue(zone, value);
    });
    zone.addEventListener("click", ()=>{
      if(latinCourseState.checked || !latinCourseState.selectedDragToken) return;
      setCourseDropzoneValue(zone, latinCourseState.selectedDragToken);
      latinCourseState.selectedDragToken = "";
      exerciseEl.querySelectorAll("[data-course-token]").forEach(other => other.classList.remove("is-selected"));
    });
  });
}

function setCourseDropzoneValue(zone, value){
  const text = courseText(value);
  if(!zone || !text) return;
  zone.textContent = text;
  zone.dataset.value = text;
  zone.classList.add("has-value");
}

function renderLatinCourseExercise(){
  const lesson = getActiveCourseLesson();
  const exercise = lesson && lesson.exercises[latinCourseState.activeExerciseIndex];
  const title = document.getElementById("course-exercise-title");
  const counter = document.getElementById("course-exercise-counter");
  const wrap = document.getElementById("course-exercise");
  const status = document.getElementById("course-status");
  const checkBtn = document.getElementById("course-check");
  const nextBtn = document.getElementById("course-next");
  if(!wrap || !title || !counter) return;
  if(status) status.textContent = "";
  if(!lesson || !exercise){
    title.textContent = tOr("courses_done_title", "Lesson complete");
    counter.textContent = "0/0";
    wrap.innerHTML = `<div class="course-finished"><strong>${escapeHTML(tOr("courses_done_title", "Lesson complete"))}</strong><p>${escapeHTML(tOr("courses_done_copy", "Nice work. The next lesson is now unlocked."))}</p></div>`;
    if(checkBtn) checkBtn.disabled = true;
    if(nextBtn) nextBtn.disabled = false;
    return;
  }
  title.textContent = exercise.title || tOr("courses_training", "Training");
  counter.textContent = `${latinCourseState.activeExerciseIndex + 1}/${lesson.exercises.length}`;
  if(exercise.type === "choice") wrap.innerHTML = renderCourseChoiceExercise(exercise);
  else if(exercise.type === "chart") wrap.innerHTML = renderCourseChartExercise(exercise);
  else if(exercise.type === "listen-match") wrap.innerHTML = renderCourseListeningMatchExercise(exercise);
  else wrap.innerHTML = renderCourseMatchExercise(exercise);
  if(checkBtn) checkBtn.disabled = false;
  if(nextBtn) nextBtn.disabled = false;
  bindCourseExerciseInteractions();
}

function updateLatinCourseDrillVisibility(lesson){
  const panel = document.querySelector(".course-drill-panel");
  if(!panel) return;
  const hasQuiz = !!(lesson && Array.isArray(lesson.exercises) && lesson.exercises.length > 0);
  panel.classList.toggle("hidden", !hasQuiz);
}

function getCourseExerciseResult(exercise){
  const wrap = document.getElementById("course-exercise");
  if(!wrap || !exercise) return { correct: false, answered: false };
  if(exercise.type === "choice"){
    const selected = wrap.querySelector(".course-choice.is-selected");
    const value = selected ? selected.getAttribute("data-course-choice") || "" : "";
    const correct = normalizeSearchLoose(value) === normalizeSearchLoose(exercise.answer);
    wrap.querySelectorAll(".course-choice").forEach(btn => {
      const btnValue = btn.getAttribute("data-course-choice") || "";
      btn.classList.toggle("is-correct", normalizeSearchLoose(btnValue) === normalizeSearchLoose(exercise.answer));
      btn.classList.toggle("is-wrong", btn === selected && !correct);
    });
    return { correct, answered: !!value };
  }
  let answered = true;
  let correct = true;
  wrap.querySelectorAll(".course-dropzone").forEach(zone => {
    const value = zone.dataset.value || "";
    const answer = zone.dataset.answer || "";
    const isRight = normalizeSearchLoose(value) === normalizeSearchLoose(answer);
    if(!value) answered = false;
    if(!isRight) correct = false;
    zone.classList.toggle("is-correct", isRight);
    zone.classList.toggle("is-wrong", !!value && !isRight);
    if(!isRight && value){
      zone.title = `${tOr("correct", "Correct")}: ${answer}`;
    }
  });
  return { correct, answered };
}

function checkLatinCourseExercise(){
  const lesson = getActiveCourseLesson();
  const exercise = lesson && lesson.exercises[latinCourseState.activeExerciseIndex];
  const status = document.getElementById("course-status");
  if(!lesson || !exercise) return false;
  const result = getCourseExerciseResult(exercise);
  if(!result.answered){
    if(status) status.textContent = tOr("courses_answer_first", "Fill in an answer first.");
    return false;
  }
  if(!latinCourseState.checked){
    latinCourseState.attemptedInSession += 1;
    if(result.correct) latinCourseState.correctInSession += 1;
  }
  latinCourseState.checked = true;
  if(status){
    status.textContent = result.correct
      ? tOr("courses_correct", "Correct. Keep going.")
      : tOr("courses_try_again", "Not quite. The highlighted answer shows what to fix.");
  }
  updateLatinCourseHeaderStats();
  return result.correct;
}

function completeLatinCourseLesson(lesson){
  const progress = loadLatinCourseProgress();
  const total = lesson && lesson.exercises ? lesson.exercises.length : 0;
  progress.completed[lesson.id] = nowIso();
  progress.scores[lesson.id] = {
    correct: latinCourseState.correctInSession,
    total,
    updatedAt: nowIso()
  };
  saveLatinCourseProgress(progress);
}

function nextLatinCourseExercise(){
  const lesson = getActiveCourseLesson();
  if(!lesson) return;
  if(!lesson.exercises || lesson.exercises.length === 0){
    completeLatinCourseLesson(lesson);
    moveToNextLatinCourseLesson(lesson);
    renderLatinCourseUI();
    return;
  }
  const exercise = lesson.exercises[latinCourseState.activeExerciseIndex];
  if(exercise && !latinCourseState.checked){
    const ok = checkLatinCourseExercise();
    if(!ok) return;
  }
  if(latinCourseState.activeExerciseIndex < lesson.exercises.length - 1){
    latinCourseState.activeExerciseIndex += 1;
    latinCourseState.checked = false;
    latinCourseState.selectedDragToken = "";
    renderLatinCourseUI();
    return;
  }
  completeLatinCourseLesson(lesson);
  moveToNextLatinCourseLesson(lesson);
  renderLatinCourseUI();
}

function moveToNextLatinCourseLesson(lesson){
  const nextLesson = latinCourseState.lessons.find((item, index) => {
    const currentIndex = latinCourseState.lessons.findIndex(x => x.id === lesson.id);
    return index > currentIndex && isCourseLessonUnlocked(index);
  });
  if(nextLesson){
    latinCourseState.activeLessonId = nextLesson.id;
    latinCourseState.activeExerciseIndex = 0;
    latinCourseState.correctInSession = 0;
    latinCourseState.attemptedInSession = 0;
    latinCourseState.checked = false;
  } else {
    latinCourseState.activeExerciseIndex = lesson.exercises.length;
    latinCourseState.checked = true;
  }
}

function updateLatinCourseHeaderStats(){
  const progress = loadLatinCourseProgress();
  const completed = Object.keys(progress.completed || {}).length;
  const total = latinCourseState.lessons.length;
  const completedEl = document.getElementById("course-completed-count");
  const scoreEl = document.getElementById("course-score-mini");
  const percentEl = document.getElementById("course-progress-percent");
  if(completedEl) completedEl.textContent = `${completed}/${total}`;
  const sessionPercent = latinCourseState.attemptedInSession
    ? Math.round((latinCourseState.correctInSession / latinCourseState.attemptedInSession) * 100)
    : 0;
  if(scoreEl) scoreEl.textContent = `${sessionPercent}%`;
  const lesson = getActiveCourseLesson();
  const lessonPercent = lesson && lesson.exercises && lesson.exercises.length
    ? Math.round((latinCourseState.activeExerciseIndex / lesson.exercises.length) * 100)
    : lesson && isCourseLessonCompleted(lesson.id)
      ? 100
      : 0;
  if(percentEl) percentEl.textContent = `${lessonPercent}%`;
}

function getSpeechLanguageForCourse(){
  return isLatinCourseTargetEnglish() ? "en-US" : "sk-SK";
}

function speakCourseTextValue(value){
  const status = document.getElementById("course-status");
  if(!("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined"){
    if(status) status.textContent = tOr("courses_speech_unavailable", "Read aloud is not available in this browser.");
    return;
  }
  const text = courseText(value);
  if(!text) return;
  try{
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = getSpeechLanguageForCourse();
    utterance.rate = 0.92;
    window.speechSynthesis.speak(utterance);
  }catch(e){
    if(status) status.textContent = tOr("courses_speech_unavailable", "Read aloud is not available in this browser.");
  }
}

function setCourseStatisticsOpen(open){
  const panel = document.getElementById("course-statistics-panel");
  const btn = document.getElementById("course-statistics-toggle");
  if(panel) panel.classList.toggle("hidden", !open);
  if(btn) btn.setAttribute("aria-expanded", open ? "true" : "false");
}

function renderLatinCourseUI(){
  if(!latinCourseState.activeCourseId){
    showLatinCourseCatalog();
    return;
  }
  const lesson = getActiveCourseLesson();
  const chapter = document.getElementById("course-chapter-label");
  const title = document.getElementById("course-active-title");
  const copy = document.getElementById("course-active-copy");
  const startBtn = document.getElementById("course-start-lesson");
  const cfg = getLatinCourseDefinition();
  const trackTitle = document.getElementById("course-track-title");
  const trackCopy = document.getElementById("course-track-copy");
  if(trackTitle) trackTitle.textContent = courseText(cfg.title);
  if(trackCopy) trackCopy.textContent = courseText(cfg.subtitle);
  if(chapter && lesson) chapter.textContent = lesson.chapter;
  if(title && lesson) title.textContent = lesson.title;
  if(copy && lesson) copy.textContent = lesson.subtitle || "";
  const hasQuiz = !!(lesson && lesson.exercises && lesson.exercises.length);
  if(startBtn){
    startBtn.textContent = lesson && lesson.generateExercises && !hasQuiz
      ? (lesson.generatorCtaLabel || getCourseUiText("Generate full chapter test", "Vygenerovať kompletný test kapitoly"))
      : hasQuiz
      ? (latinCourseState.activeExerciseIndex > 0 ? tOr("continue", "Continue") : tOr("courses_start_lesson", "Start lesson"))
      : getCourseUiText("Complete chapter", "Dokončiť kapitolu");
  }
  renderLatinCourseLessonList();
  renderLatinCourseLessonContent(lesson);
  renderLatinCourseChart();
  renderLatinCourseFocus(lesson);
  updateLatinCourseDrillVisibility(lesson);
  if(hasQuiz) renderLatinCourseExercise();
  updateLatinCourseHeaderStats();
}

async function openLatinCourseScreen(){
  showScreen("screen-courses");
  const catalogList = document.getElementById("course-catalog-list");
  document.getElementById("course-catalog")?.classList.remove("hidden");
  document.getElementById("course-shell")?.classList.add("hidden");
  renderLatinCourseCatalog();
  try{
    await ensureLatinCourseLoaded();
    showLatinCourseCatalog();
  }catch(e){
    console.warn("Latin course failed:", e);
    renderLatinCourseCatalog();
    if(catalogList){
      catalogList.insertAdjacentHTML("beforeend", `<p class="feature-status" data-status-tone="error">${escapeHTML(tOr("feature_load_failed", "Failed to load the Latin course."))}</p>`);
    }
  }
}

function resetLatinCourseProgress(){
  const confirmText = tOr("courses_reset_confirm", "Reset all course progress?");
  if(!window.confirm(confirmText)) return;
  saveLatinCourseProgress({ completed: {}, scores: {} });
  latinCourseState.activeLessonId = latinCourseState.lessons[0] ? latinCourseState.lessons[0].id : "";
  latinCourseState.activeExerciseIndex = 0;
  latinCourseState.checked = false;
  latinCourseState.correctInSession = 0;
  latinCourseState.attemptedInSession = 0;
  renderLatinCourseUI();
}

// --- Anamnesis helpers ---
let anamnesisSaveTimer = null;
let pendingAnamnesisTypeSwitch = null;
const ANAMNESIS_NOTES_BULLETS_KEY = "anamnesis_notes_bullets";
let psychiatryAnamnesisRows = null;
const psychiatryTermExplanations = new Map();
let psychiatryTermExplanationsLoaded = false;
const PSY_HELP_POPOVER_ID = "psy-help-popover";
let psychiatryHelpPopoverEl = null;
let psychiatryHelpActiveButton = null;
let psychiatryHelpActiveAnchor = null;

const ANAMNESIS_REPEATERS = [
  {
    rowsId: "pmh-operations-rows",
    addId: "pmh-operations-add",
    prefix: "pmh_operations",
    columns: [
      { key: "date", placeholder: "Date" },
      { key: "procedure", placeholder: "Procedure/Diagnosis" },
      { key: "outcome", placeholder: "Outcome" }
    ]
  },
  {
    rowsId: "medication-rows",
    addId: "medication-add",
    prefix: "medication_list",
    columns: [
      { key: "drug", placeholder: "Drug", anamKey: "anam_drug" },
      { key: "dose", placeholder: "Dose", anamKey: "anam_dose" },
      { key: "frequency", placeholder: "Frequency", anamKey: "anam_medication_frequency" },
      { key: "indication", placeholder: "Indication", anamKey: "anam_indication" }
    ]
  },
  {
    rowsId: "family-history-rows",
    addId: "family-history-add",
    prefix: "family_history",
    columns: [
      { key: "disease", placeholder: "Disease", anamKey: "anam_choroba" },
      { key: "details", placeholder: "Details", anamKey: "anam_detaily" },
      { key: "relation", placeholder: "Relation to p.", anamKey: "anam_relation_to_p" }
    ]
  },
  {
    rowsId: "ped-hospitalizations-rows",
    addId: "ped-hospitalizations-add",
    prefix: "ped_hospitalizations",
    columns: [
      { key: "date", placeholder: "Date" },
      { key: "procedure", placeholder: "Procedure/Diagnosis" },
      { key: "outcome", placeholder: "Outcome" }
    ]
  },
  {
    rowsId: "ped-planned-op-rows",
    addId: "ped-planned-op-add",
    prefix: "ped_planned_op",
    columns: [
      { key: "date", placeholder: "Date" },
      { key: "procedure", placeholder: "Procedure/Diagnosis" },
      { key: "outcome", placeholder: "Outcome" }
    ]
  },
  {
    rowsId: "ped-medication-rows",
    addId: "ped-medication-add",
    prefix: "ped_medication",
    columns: [
      { key: "drug", placeholder: "Drug", anamKey: "anam_drug" },
      { key: "dose", placeholder: "Dose", anamKey: "anam_dose" },
      { key: "frequency", placeholder: "Frequency", anamKey: "anam_medication_frequency" },
      { key: "indication", placeholder: "Indication", anamKey: "anam_indication" }
    ]
  },
  {
    rowsId: "pmh-planned-op-rows",
    addId: "pmh-planned-op-add",
    prefix: "pmh_planned_op",
    columns: [
      { key: "date", placeholder: "Date" },
      { key: "procedure", placeholder: "Procedure/Diagnosis" },
      { key: "outcome", placeholder: "Outcome" }
    ]
  }
];

function getRepeaterConfigByRowsId(rowsId){
  return ANAMNESIS_REPEATERS.find(c => c.rowsId === rowsId);
}

function buildRepeaterRow(rowsId, index){
  const cfg = getRepeaterConfigByRowsId(rowsId);
  if(!cfg) return null;
  const row = document.createElement("div");
  row.className = "anam-repeater-row";
  row.dataset.index = String(index);
  cfg.columns.forEach(col => {
    const input = document.createElement("input");
    input.name = `${cfg.prefix}_${col.key}_${index}`;
    input.placeholder = col.placeholder;
    if(col.anamKey) input.dataset.anamKey = col.anamKey;
    row.appendChild(input);
  });
  if(cfg.columns.some(col => col.key === "drug")){
    const searchBtn = document.createElement("button");
    searchBtn.type = "button";
    searchBtn.className = "anam-remove-row anam-search-row";
    searchBtn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M10.5 4a6.5 6.5 0 1 0 4.02 11.61l4.44 4.43 1.41-1.41-4.43-4.44A6.5 6.5 0 0 0 10.5 4Zm0 2a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9Z" fill="currentColor"/></svg>`;
    searchBtn.dataset.anamTitleKey = "v80_search_drug_google";
    searchBtn.dataset.anamBaseTitle = "Search this drug on Google";
    const searchDrugLabel = translateAnamnesisById("v80_search_drug_google", "Search this drug on Google");
    searchBtn.title = searchDrugLabel;
    searchBtn.setAttribute("aria-label", searchDrugLabel);
    searchBtn.addEventListener("click", ()=>{
      const drugInput = row.querySelector(`input[name="${cfg.prefix}_drug_${index}"]`);
      const query = String(drugInput?.value || "").trim();
      if(!query){
        if(drugInput) drugInput.focus();
        return;
      }
      const lang = normalizeLanguage(state.language);
      const suffix = (lang === "Slovensky") ? "použitie lieku" : "drug use";
      const q = encodeURIComponent(`${query} ${suffix}`);
      window.open(`https://www.google.com/search?q=${q}`, "_blank", "noopener,noreferrer");
    });
    row.appendChild(searchBtn);
  }
  const del = document.createElement("button");
  del.type = "button";
  del.className = "anam-remove-row";
  del.textContent = "-";
  del.addEventListener("click", ()=>{
    const wrap = document.getElementById(rowsId);
    if(!wrap) return;
    if(wrap.children.length <= 1){
      const first = wrap.querySelector(".anam-repeater-row");
      if(!first) return;
      first.querySelectorAll("input").forEach(i=>{ i.value = ""; });
      scheduleAnamnesisSave();
      return;
    }
    row.remove();
    scheduleAnamnesisSave();
  });
  row.appendChild(del);
  return row;
}

function addRepeaterRow(rowsId){
  const wrap = document.getElementById(rowsId);
  if(!wrap) return;
  const max = [...wrap.querySelectorAll(".anam-repeater-row")]
    .map(r => Number(r.dataset.index || "0"))
    .reduce((a,b)=>Math.max(a,b), 0);
  const row = buildRepeaterRow(rowsId, max + 1);
  if(row){
    wrap.appendChild(row);
    // New dynamic rows need immediate i18n pass.
    applyAnamnesisTranslationsToDom();
    refreshAnamnesisInputMode();
  }
}

function bindAnamnesisRepeaterButton(addId, rowsId){
  const btn = document.getElementById(addId);
  if(!btn || btn.dataset.bound === "1") return;
  btn.dataset.bound = "1";
  btn.addEventListener("click", ()=>{
    addRepeaterRow(rowsId);
    scheduleAnamnesisSave();
  });
}

function bindAllAnamnesisRepeaterButtons(){
  for(const cfg of ANAMNESIS_REPEATERS){
    bindAnamnesisRepeaterButton(cfg.addId, cfg.rowsId);
  }
}

function initAnamnesisRepeaters(savedData, form = getActiveAnamnesisForm()){
  for(const cfg of ANAMNESIS_REPEATERS){
    const wrap = document.getElementById(cfg.rowsId);
    if(!wrap || (form && !form.contains(wrap))) continue;
    wrap.innerHTML = "";
    const indices = new Set();
    const pattern = new RegExp(`^${cfg.prefix}_[a-z_]+_(\\d+)$`);
    for(const key of Object.keys(savedData || {})){
      const match = key.match(pattern);
      if(match && Number(match[1]) > 0) indices.add(Number(match[1]));
    }
    for(const i of (indices.size ? [...indices].sort((a,b)=>a-b) : [1])){
      const row = buildRepeaterRow(cfg.rowsId, i);
      if(row) wrap.appendChild(row);
    }
  }
  // Repeater rows are recreated dynamically, so re-apply translations afterwards.
  applyAnamnesisTranslationsToDom();
  refreshAnamnesisInputMode();
}

function updatePlannedOperationVisibility(){
  const wrap = document.getElementById("pmh-planned-op-wrap");
  if(!wrap) return;
  const yes = document.querySelector('input[name="pmh_planned_op"][value="yes"]');
  wrap.classList.toggle("hidden", !(yes && yes.checked));
}

function updatePmhAnaesthesiaVisibility(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document;
  const yes = scope.querySelector('input[name="pmh_previous_operations"][value="yes"]');
  const wrap = document.getElementById("pmh-anesthesia-wrap");
  if(wrap) wrap.classList.toggle("hidden", !(yes && yes.checked));
}

function updateHousingVisibility(){
  const house = document.getElementById("social-house");
  const flat = document.getElementById("social-flat");
  const homeless = document.getElementById("social-homeless");
  const houseWrap = document.getElementById("social-house-wrap");
  const flatWrap = document.getElementById("social-flat-wrap");
  const homelessWrap = document.getElementById("social-homeless-wrap");
  if(houseWrap) houseWrap.classList.toggle("hidden", !(house && house.checked));
  if(flatWrap) flatWrap.classList.toggle("hidden", !(flat && flat.checked));
  if(homelessWrap) homelessWrap.classList.toggle("hidden", !(homeless && homeless.checked));
}

function normalizeHousingSelection(preferredId = ""){
  const ids = ["social-house", "social-flat", "social-homeless"];
  const boxes = ids
    .map(id => document.getElementById(id))
    .filter(Boolean);
  if(boxes.length === 0) return;

  const preferred = preferredId ? document.getElementById(preferredId) : null;
  if(preferred && preferred.checked){
    boxes.forEach(cb => { if(cb !== preferred) cb.checked = false; });
    return;
  }

  const checked = boxes.filter(cb => cb.checked);
  if(checked.length <= 1) return;
  const keep = checked[0];
  checked.slice(1).forEach(cb => { cb.checked = false; });
  keep.checked = true;
}

function normalizeEmploymentSelection(preferredName = ""){
  const names = ["social_working", "social_retired", "social_unemployed"];
  const boxes = names
    .map(name => document.querySelector(`input[name="${name}"]`))
    .filter(Boolean);
  if(boxes.length === 0) return;

  const preferred = preferredName ? document.querySelector(`input[name="${preferredName}"]`) : null;
  if(preferred && preferred.checked){
    boxes.forEach(cb => { if(cb !== preferred) cb.checked = false; });
    return;
  }

  const checked = boxes.filter(cb => cb.checked);
  if(checked.length <= 1) return;
  const keep = checked[0];
  checked.slice(1).forEach(cb => { cb.checked = false; });
  keep.checked = true;
}

function normalizeMaritalSelection(preferredName = ""){
  const names = ["social_single", "social_married", "social_divorced", "social_widowed"];
  const boxes = names
    .map(name => document.querySelector(`input[name="${name}"]`))
    .filter(Boolean);
  if(boxes.length === 0) return;

  const preferred = preferredName ? document.querySelector(`input[name="${preferredName}"]`) : null;
  if(preferred && preferred.checked){
    boxes.forEach(cb => { if(cb !== preferred) cb.checked = false; });
    return;
  }

  const checked = boxes.filter(cb => cb.checked);
  if(checked.length <= 1) return;
  const keep = checked[0];
  checked.slice(1).forEach(cb => { cb.checked = false; });
  keep.checked = true;
}

function normalizeLivingSelection(preferredName = ""){
  const names = ["social_alone", "social_family"];
  const boxes = names
    .map(name => document.querySelector(`input[name="${name}"]`))
    .filter(Boolean);
  if(boxes.length === 0) return;

  const preferred = preferredName ? document.querySelector(`input[name="${preferredName}"]`) : null;
  if(preferred && preferred.checked){
    boxes.forEach(cb => { if(cb !== preferred) cb.checked = false; });
    return;
  }

  const checked = boxes.filter(cb => cb.checked);
  if(checked.length <= 1) return;
  const keep = checked[0];
  checked.slice(1).forEach(cb => { cb.checked = false; });
  keep.checked = true;
}

function normalizeParentsAliveSelection(preferredName = ""){
  const names = ["family_parents_both", "family_parents_one", "family_parents_none"];
  const boxes = names
    .map(name => document.querySelector(`input[name="${name}"]`))
    .filter(Boolean);
  if(boxes.length === 0) return;

  const preferred = preferredName ? document.querySelector(`input[name="${preferredName}"]`) : null;
  if(preferred && preferred.checked){
    boxes.forEach(cb => { if(cb !== preferred) cb.checked = false; });
    return;
  }

  const checked = boxes.filter(cb => cb.checked);
  if(checked.length <= 1) return;
  const keep = checked[0];
  checked.slice(1).forEach(cb => { cb.checked = false; });
  keep.checked = true;
}

function updateMedicationConditionalVisibility(){
  const misuseYes = document.querySelector('input[name="med_misuse"][value="yes"]');
  const wrap = document.getElementById("med-misuse-notes-wrap");
  if(wrap) wrap.classList.toggle("hidden", !(misuseYes && misuseYes.checked));
}

function updateMedicationDetailsVisibility(){
  const otcYes = document.querySelector('input[name="med_otc"][value="yes"]');
  const supplementsYes = document.querySelector('input[name="med_supplements"][value="yes"]');
  const otcWrap = document.getElementById("med-otc-details-wrap");
  const supplementsWrap = document.getElementById("med-supplements-details-wrap");
  if(otcWrap) otcWrap.classList.toggle("hidden", !(otcYes && otcYes.checked));
  if(supplementsWrap) supplementsWrap.classList.toggle("hidden", !(supplementsYes && supplementsYes.checked));
}

function updateBloodTransfusionVisibility(){
  const transfusionYes = document.querySelector('input[name="blood_transfusion"][value="yes"]');
  const reactionYes = document.querySelector('input[name="blood_transfusion_reaction"][value="yes"]');
  const detailsWrap = document.getElementById("blood-transfusion-details-wrap");
  const reactionNotesWrap = document.getElementById("blood-transfusion-reaction-notes-wrap");
  const showDetails = !!(transfusionYes && transfusionYes.checked);
  if(detailsWrap) detailsWrap.classList.toggle("hidden", !showDetails);
  if(reactionNotesWrap){
    const showReactionNotes = showDetails && !!(reactionYes && reactionYes.checked);
    reactionNotesWrap.classList.toggle("hidden", !showReactionNotes);
  }
}

const SPL_EXAMINATION_REGIONS = [
  { name: "spl_head_status", wrapId: "spl-head-abnormal", prefix: "spl_head_", notes: ["spl_head_notes"] },
  { name: "spl_neck_status", wrapId: "spl-neck-abnormal", prefix: "spl_neck_", notes: ["spl_neck_notes"] },
  { name: "spl_resp_status", wrapId: "spl-resp-abnormal", prefix: "spl_resp_", extraPrefixes: ["spl_thorax_"], notes: ["spl_thorax_notes"] },
  { name: "spl_cv_status", wrapId: "spl-cv-abnormal", prefix: "spl_cv_", notes: [] },
  { name: "spl_abd_status", wrapId: "spl-abd-abnormal", prefix: "spl_abd_", notes: ["spl_abdomen_notes"] },
  { name: "spl_limbs_status", wrapId: "spl-limbs-abnormal", prefix: "spl_limbs_", notes: ["spl_limbs_notes"] },
  { name: "spl_spine_status", wrapId: "spl-spine-abnormal", prefix: "spl_spine_", notes: ["spl_spine_notes"] }
];

function updateAutomaticBmi(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  if(!scope) return;
  const weightInput = scope.querySelector('input[name="vital_weight"]');
  const heightInput = scope.querySelector('input[name="vital_height"]');
  const bmiInput = scope.querySelector('input[name="vital_bmi"]');
  if(!weightInput || !heightInput || !bmiInput) return;
  const normalizeNumber = value => Number(String(value || "").trim().replace(",", "."));
  const weightKg = normalizeNumber(weightInput.value);
  const heightCm = normalizeNumber(heightInput.value);
  if(Number.isFinite(weightKg) && weightKg > 0 && Number.isFinite(heightCm) && heightCm > 0){
    const heightM = heightCm / 100;
    const bmi = weightKg / (heightM * heightM);
    bmiInput.value = Number.isFinite(bmi) ? bmi.toFixed(1) : "";
  } else if(weightInput.value || heightInput.value){
    bmiInput.value = "";
  }
}

function getSplExaminationStatus(scope, config){
  const checked = scope.querySelector(`input[name="${config.name}"]:checked`);
  return checked ? checked.value : "";
}

function updateSplExaminationRegionVisibility(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  if(!scope) return;
  SPL_EXAMINATION_REGIONS.forEach(config => {
    const wrap = document.getElementById(config.wrapId);
    if(!wrap) return;
    wrap.classList.toggle("hidden", getSplExaminationStatus(scope, config) !== "abnormal");
  });
}

function clearSplAbnormalSelections(scope, config){
  const wrap = document.getElementById(config.wrapId);
  if(!wrap) return;
  wrap.querySelectorAll('input[type="checkbox"]').forEach(input => { input.checked = false; });
}

function normalizeSplExaminationSelections(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  if(!scope) return;
  SPL_EXAMINATION_REGIONS.forEach(config => {
    const status = getSplExaminationStatus(scope, config);
    if(status && status !== "abnormal") clearSplAbnormalSelections(scope, config);
  });
  updateSplExaminationRegionVisibility(scope);
}

function inferLegacySplExaminationStatus(form = null, data = null){
  const scope = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  if(!scope || !data || typeof data !== "object") return;
  SPL_EXAMINATION_REGIONS.forEach(config => {
    if(Object.prototype.hasOwnProperty.call(data, config.name)) return;
    const prefixes = [config.prefix, ...(config.extraPrefixes || [])];
    const hasPositiveFinding = Object.entries(data).some(([key, value]) =>
      prefixes.some(prefix => key.startsWith(prefix)) && key !== config.name && value === true
    );
    if(hasPositiveFinding){
      const abnormal = scope.querySelector(`input[name="${config.name}"][value="abnormal"]`);
      if(abnormal) abnormal.checked = true;
    }
  });
}

function handleSplExaminationStatusChange(target, form = null){
  if(!target || !String(target.name || "").startsWith("spl_") || !String(target.name || "").endsWith("_status")) return false;
  const config = SPL_EXAMINATION_REGIONS.find(item => item.name === target.name);
  if(!config) return false;
  const scope = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  if(!scope) return false;
  if(target.checked && target.value !== "abnormal") clearSplAbnormalSelections(scope, config);
  updateSplExaminationRegionVisibility(scope);
  return true;
}

function renumberInternalAnamnesisSections(form = null){
  const targetForm = form && typeof form.querySelector === "function"
    ? form
    : document.getElementById("anamnesis-form");
  if(!targetForm) return;

  let visibleOrdinal = 0;
  const sections = [...targetForm.children].filter(el => el && el.classList && el.classList.contains("anam-section"));
  sections.forEach(section => {
    if(section.classList.contains("hidden") || section.hidden) return;
    const heading = section.querySelector(":scope > h3, :scope > summary > strong, :scope > summary");
    if(!heading) return;
    visibleOrdinal += 1;

    // Keep the existing text node alive so the translation cache remains valid.
    // Translation may restore the original hard-coded ordinal; this function is
    // called again after translation and whenever sex changes.
    const textNode = [...heading.childNodes].find(node => node.nodeType === Node.TEXT_NODE && String(node.nodeValue || "").trim());
    if(!textNode) return;
    const raw = String(textNode.nodeValue || "");
    const match = raw.match(/^(\s*)(?:\d+\s*[.)-]?\s*)?(.*)$/s);
    if(!match) return;
    textNode.nodeValue = `${match[1]}${visibleOrdinal}. ${String(match[2] || "").trimStart()}`;
  });
}

function updateGynecologicalDetailVisibility(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document;
  const female = scope.querySelector('input[name="ident_sex"][value="female"]');
  const isFemale = !!(female && female.checked);
  const toggle = (name, wrapId) => {
    const yes = scope.querySelector(`input[name="${name}"][value="yes"]`);
    const wrap = document.getElementById(wrapId);
    if(wrap) wrap.classList.toggle("hidden", !(isFemale && yes && yes.checked));
  };
  toggle("gyn_children", "gyn-children-details-wrap");
  toggle("gyn_deliveries", "gyn-deliveries-details-wrap");
  toggle("gyn_miscarriage", "gyn-miscarriage-details-wrap");
}

function updateGynecologicalVisibility(form = null){
  const scope = form && typeof form.querySelector === "function" ? form : document;
  const targetForm = form && typeof form.querySelector === "function" ? form : document.getElementById("anamnesis-form");
  const wrap = document.getElementById("anam-gyn-section");
  const female = scope.querySelector('input[name="ident_sex"][value="female"]');
  const isFemale = !!(female && female.checked);
  if(wrap) wrap.classList.toggle("hidden", !isFemale);
  updateGynecologicalDetailVisibility(targetForm || scope);
  renumberInternalAnamnesisSections(targetForm);
}

function updatePediatricsBloodTransfusionVisibility(){
  const transfusionYes = document.querySelector('input[name="ped_blood_transfusion"][value="yes"]');
  const reactionYes = document.querySelector('input[name="ped_blood_transfusion_reaction"][value="yes"]');
  const detailsWrap = document.getElementById("ped-blood-transfusion-details-wrap");
  const reactionNotesWrap = document.getElementById("ped-blood-transfusion-reaction-notes-wrap");
  const showDetails = !!(transfusionYes && transfusionYes.checked);
  if(detailsWrap) detailsWrap.classList.toggle("hidden", !showDetails);
  if(reactionNotesWrap){
    const showReactionNotes = showDetails && !!(reactionYes && reactionYes.checked);
    reactionNotesWrap.classList.toggle("hidden", !showReactionNotes);
  }
}

function updatePediatricsMedicationConditionalVisibility(){
  const misuseYes = document.querySelector('input[name="ped_med_misuse"][value="yes"]');
  const wrap = document.getElementById("ped-med-misuse-notes-wrap");
  if(wrap) wrap.classList.toggle("hidden", !(misuseYes && misuseYes.checked));
}

function updatePediatricsMedicationDetailsVisibility(){
  const otcYes = document.querySelector('input[name="ped_med_otc"][value="yes"]');
  const supplementsYes = document.querySelector('input[name="ped_med_supplements"][value="yes"]');
  const otcWrap = document.getElementById("ped-med-otc-details-wrap");
  const supplementsWrap = document.getElementById("ped-med-supplements-details-wrap");
  if(otcWrap) otcWrap.classList.toggle("hidden", !(otcYes && otcYes.checked));
  if(supplementsWrap) supplementsWrap.classList.toggle("hidden", !(supplementsYes && supplementsYes.checked));
}

function updatePediatricsPlannedOperationVisibility(){
  const wrap = document.getElementById("ped-planned-op-wrap");
  const yes = document.querySelector('input[name="ped_planned_op"][value="yes"]');
  if(wrap) wrap.classList.toggle("hidden", !(yes && yes.checked));
}

function updateHpiRadiationVisibility(){
  const yes = document.querySelector('input[name="hpi_radiation"][value="yes"]');
  const wrap = document.getElementById("hpi-radiation-where-wrap");
  if(wrap) wrap.classList.toggle("hidden", !(yes && yes.checked));
}

function setAnamnesisNotesDrawerOpen(open){
  const toggle = document.getElementById("anamnesis-notes-toggle");
  const drawer = document.getElementById("anamnesis-notes-drawer");
  if(!drawer) return;
  const screen = document.getElementById("screen-anamnesis");
  const next = !!open && !!(screen && screen.classList.contains("anamnesis-record-open"));
  drawer.classList.toggle("open", next);
  drawer.setAttribute("aria-hidden", next ? "false" : "true");
  if(toggle) toggle.setAttribute("aria-expanded", next ? "true" : "false");
}

function setAnamnesisSectionsDrawerOpen(open){
  const toggle = document.getElementById("anamnesis-sections-toggle");
  const drawer = document.getElementById("anamnesis-section-nav");
  if(!drawer) return;
  const screen = document.getElementById("screen-anamnesis");
  const next = !!open && !!(screen && screen.classList.contains("anamnesis-record-open"));
  drawer.classList.toggle("open", next);
  drawer.setAttribute("aria-hidden", next ? "false" : "true");
  if(toggle) toggle.setAttribute("aria-expanded", next ? "true" : "false");
}

function closeAnamnesisSideDrawers(){
  setAnamnesisNotesDrawerOpen(false);
  setAnamnesisSectionsDrawerOpen(false);
}

function initAnamnesisSectionsDrawer(){
  const toggle = document.getElementById("anamnesis-sections-toggle");
  const drawer = document.getElementById("anamnesis-section-nav");
  const close = document.getElementById("anamnesis-sections-close");
  const edge = document.getElementById("anamnesis-sections-edge");
  if(!toggle || !drawer || !close || !edge) return;

  toggle.addEventListener("click", ()=>{
    const willOpen = !drawer.classList.contains("open");
    setAnamnesisNotesDrawerOpen(false);
    setAnamnesisSectionsDrawerOpen(willOpen);
  });
  close.addEventListener("click", ()=> setAnamnesisSectionsDrawerOpen(false));
  edge.addEventListener("click", ()=> setAnamnesisSectionsDrawerOpen(false));
  document.addEventListener("keydown", (event)=>{
    if(event.key === "Escape" && drawer.classList.contains("open")){
      setAnamnesisSectionsDrawerOpen(false);
    }
  });
}

function initAnamnesisNotesDrawer(){
  const toggle = document.getElementById("anamnesis-notes-toggle");
  const drawer = document.getElementById("anamnesis-notes-drawer");
  const close = document.getElementById("anamnesis-notes-close");
  const edge = document.getElementById("anamnesis-notes-edge");
  const notes = document.getElementById("anamnesis-notes-text");
  const bullets = document.getElementById("anamnesis-notes-bullets");
  if(!toggle || !drawer || !close || !edge || !notes || !bullets) return;

  try{ bullets.checked = localStorage.getItem(ANAMNESIS_NOTES_BULLETS_KEY) === "1"; }catch(e){}
  bullets.addEventListener("change", ()=>{
    try{ localStorage.setItem(ANAMNESIS_NOTES_BULLETS_KEY, bullets.checked ? "1" : "0"); }catch(e){}
  });

  toggle.addEventListener("click", ()=>{
    const willOpen = !drawer.classList.contains("open");
    setAnamnesisSectionsDrawerOpen(false);
    setAnamnesisNotesDrawerOpen(willOpen);
  });
  close.addEventListener("click", ()=> setAnamnesisNotesDrawerOpen(false));
  edge.addEventListener("click", ()=> setAnamnesisNotesDrawerOpen(false));

  notes.addEventListener("keydown", (e)=>{
    if(e.key !== "Enter" || !bullets.checked) return;
    const s = notes.selectionStart ?? 0;
    const epos = notes.selectionEnd ?? 0;
    const value = notes.value;
    const lineStart = value.lastIndexOf("\n", Math.max(0, s - 1)) + 1;
    const linePrefix = value.slice(lineStart, s);
    if(linePrefix.trim() === ""){
      e.preventDefault();
      notes.value = value.slice(0, s) + "- " + value.slice(epos);
      notes.selectionStart = notes.selectionEnd = s + 2;
      return;
    }
    e.preventDefault();
    notes.value = value.slice(0, s) + "\n- " + value.slice(epos);
    notes.selectionStart = notes.selectionEnd = s + 3;
    scheduleAnamnesisSave();
  });
}

const anamnesisMobileToolbarState = {
  initialized: false,
  lastScrollY: 0,
  expanded: true,
  revealVisible: false,
  scrollHost: null
};
let anamnesisPhoneToolsOpen = false;
let anamnesisPhoneRegistryVisible = false;

function usesFloatingAnamnesisToolbar(){
  return isPhoneAnamnesisLayoutMode();
}

function isPhoneAnamnesisLayoutMode(){
  return getResolvedAnamnesisLayoutMode() === "phone";
}

function getAnamnesisScrollHost(){
  return document.querySelector("main") || document.scrollingElement || document.documentElement || document.body || null;
}

function getAnamnesisScrollTop(){
  const host = getAnamnesisScrollHost();
  if(host && typeof host.scrollTop === "number") return Math.max(host.scrollTop, 0);
  return Math.max(window.scrollY || window.pageYOffset || 0, 0);
}

function updateAnamnesisMobileToolbarMetrics(){
  const screen = document.getElementById("screen-anamnesis");
  const toolbar = document.querySelector("#screen-anamnesis .anamnesis-patient-toolbar");
  if(!screen || !toolbar) return;
  const style = window.getComputedStyle(toolbar);
  const marginBottom = parseFloat(style.marginBottom || "0") || 0;
  const offset = Math.ceil(toolbar.getBoundingClientRect().height + marginBottom);
  screen.style.setProperty("--anam-toolbar-mobile-offset", `${Math.max(120, offset)}px`);
}

function applyAnamnesisMobileToolbarState(expanded, revealVisible){
  const screen = document.getElementById("screen-anamnesis");
  const reveal = document.getElementById("anamnesis-toolbar-reveal");
  if(!screen) return;
  screen.classList.toggle("anam-mobile-toolbar-collapsed", !expanded);
  screen.classList.toggle("anam-mobile-toolbar-reveal-visible", !expanded && revealVisible);
  if(reveal) reveal.setAttribute("aria-expanded", expanded ? "true" : "false");
  anamnesisMobileToolbarState.expanded = expanded;
  anamnesisMobileToolbarState.revealVisible = revealVisible;
}

function setAnamnesisPhoneToolsOpen(open){
  const screen = document.getElementById("screen-anamnesis");
  const toggle = document.getElementById("anamnesis-mobile-tools-toggle");
  const next = !!open;
  syncAnamnesisSettingsPlacement();
  anamnesisPhoneToolsOpen = next;
  if(screen) screen.classList.toggle("anam-mobile-tools-open", next);
  if(toggle) toggle.setAttribute("aria-expanded", next ? "true" : "false");
}

function buildAnamnesisMobileSubtitle(record){
  if(!record) return tOr("anamnesis_registry_hint", "Select an existing patient or create a new anamnesis record.");
  const parts = [];
  const complaint = String(record.chiefComplaint || "").trim();
  if(complaint) parts.push(complaint);
  if(parts.length) return parts.join(" | ");
  return tOr("anamnesis_mobile_editor_hint", "Continue documenting this patient record.");
}

function getAnamnesisRecordDisplayName(record){
  const shared = extractSharedAnamnesisFields(record ? record.sharedFields : null);
  return String(
    record && (record.name || shared.ident_full_name)
      ? (record.name || shared.ident_full_name)
      : tOr("anamnesis_unnamed_patient", "Unnamed patient")
  ).trim();
}

function getAnamnesisRecordAgeLabel(record){
  const age = Number(record && record.age);
  return Number.isFinite(age) && age >= 0 ? `${age} y` : "";
}

function updateAnamnesisTypeIndicators(type, opts = {}){
  const { showPatientsLabel = false } = opts;
  const desktopLabelEl = document.getElementById("anamnesis-patient-type-copy");
  const mobileBadgeEl = document.getElementById("anamnesis-mobile-workflow-badge");
  const nextLabel = showPatientsLabel
    ? tOr("anamnesis_patients", "Patients")
    : getAnamnesisTypeLabel(type);
  if(desktopLabelEl) desktopLabelEl.textContent = nextLabel;
  if(mobileBadgeEl) mobileBadgeEl.textContent = nextLabel;
}

function updateAnamnesisMobileHeader(record){
  const titleEl = document.getElementById("anamnesis-editor-title");
  const subtitleEl = document.getElementById("anamnesis-editor-subtitle");
  const mobileTitleEl = document.getElementById("anamnesis-mobile-title");
  const mobileSubtitleEl = document.getElementById("anamnesis-mobile-subtitle");
  const patientsButton = document.getElementById("anamnesis-show-patients");
  const mobileBackButton = document.getElementById("anamnesis-mobile-back");
  const mobileSaveButton = document.getElementById("anamnesis-mobile-save");
  const nextTitle = record
    ? getAnamnesisRecordDisplayName(record)
    : tOr("anamnesis_patients", "Patients");
  const nextAge = record ? getAnamnesisRecordAgeLabel(record) : "";
  const nextSubtitle = buildAnamnesisMobileSubtitle(record);
  if(titleEl){
    titleEl.textContent = record
      ? nextTitle
      : tOr("anamnesis_unnamed_patient", "Unnamed patient");
  }
  if(subtitleEl){
    subtitleEl.textContent = nextSubtitle;
  }
  if(mobileTitleEl){
    mobileTitleEl.innerHTML = nextAge
      ? `<span class="anamnesis-mobile-name">${escapeHTML(nextTitle)}</span><span class="anamnesis-mobile-age">${escapeHTML(nextAge)}</span>`
      : `<span class="anamnesis-mobile-name">${escapeHTML(nextTitle)}</span>`;
  }
  if(mobileSubtitleEl){
    mobileSubtitleEl.textContent = nextSubtitle;
  }
  if(patientsButton){
    patientsButton.hidden = !record;
    patientsButton.disabled = !record;
  }
  if(mobileBackButton){
    mobileBackButton.hidden = !record;
    mobileBackButton.disabled = !record;
  }
  if(mobileSaveButton){
    mobileSaveButton.disabled = !record;
  }
  updateAnamnesisTypeIndicators(record ? record.anamnesisType : "internal", { showPatientsLabel: !record });
}

function updateAnamnesisMobileHeaderPreview(){
  const current = getActiveAnamnesisPatientRecord();
  if(!current){
    updateAnamnesisMobileHeader(null);
    return;
  }
  const preview = { ...current };
  const form = getActiveAnamnesisForm();
  if(form){
    const nameInput = form.querySelector('[name="ident_full_name"]');
    const ageInput = form.querySelector('[name="ident_age"]');
    const complaintInput = form.querySelector('[name="chief_complaint"]');
    if(nameInput && String(nameInput.value || "").trim()) preview.name = String(nameInput.value || "").trim();
    if(ageInput && String(ageInput.value || "").trim()){
      preview.age = parseAnamnesisAge(ageInput.value);
    }
    if(complaintInput && String(complaintInput.value || "").trim()) preview.chiefComplaint = String(complaintInput.value || "").trim();
  }
  const typeEl = document.getElementById("anamnesis-patient-type");
  if(typeEl) preview.anamnesisType = typeEl.value;
  updateAnamnesisMobileHeader(preview);
}

function focusAnamnesisRegistryList(){
  const registryCard = document.getElementById("anamnesis-registry-card");
  if(!registryCard) return;
  try{
    registryCard.scrollIntoView({
      block: "start",
      behavior: prefersReducedMotion() ? "auto" : "smooth"
    });
  }catch(e){}
}

function showAnamnesisPatientListView(opts = {}){
  const { focus = true } = opts;
  const record = getActiveAnamnesisPatientRecord();
  if(record && !anamnesisPhoneRegistryVisible){
    clearTimeout(anamnesisSaveTimer);
    anamnesisSaveTimer = null;
    saveAnamnesisForm({ silent: true });
  }
  anamnesisPhoneRegistryVisible = true;
  setAnamnesisPhoneToolsOpen(false);
  updateAnamnesisEditorChrome(getActiveAnamnesisPatientRecord());
  if(focus){
    requestAnimationFrame(()=> focusAnamnesisRegistryList());
  }
}

function syncAnamnesisMobileToolbar(opts = {}){
  const { forceExpanded = null, forceCollapsed = null } = opts;
  const screen = document.getElementById("screen-anamnesis");
  const editorCard = document.getElementById("anamnesis-editor-card");
  const currentY = getAnamnesisScrollTop();
  if(!screen || !editorCard || editorCard.classList.contains("hidden") || !usesFloatingAnamnesisToolbar()){
    if(screen){
      screen.classList.remove("anam-mobile-toolbar-collapsed", "anam-mobile-toolbar-reveal-visible");
      screen.style.removeProperty("--anam-toolbar-mobile-offset");
    }
    anamnesisMobileToolbarState.expanded = false;
    anamnesisMobileToolbarState.revealVisible = false;
    anamnesisMobileToolbarState.lastScrollY = currentY;
    return;
  }

  updateAnamnesisMobileToolbarMetrics();
  let expanded = anamnesisMobileToolbarState.expanded;
  let revealVisible = anamnesisMobileToolbarState.revealVisible;

  if(forceExpanded === true){
    expanded = false;
    revealVisible = false;
  } else if(forceCollapsed === true){
    expanded = false;
    revealVisible = true;
  } else {
    expanded = false;
    revealVisible = !expanded;
  }

  applyAnamnesisMobileToolbarState(expanded, revealVisible);
  if(expanded){
    requestAnimationFrame(()=> updateAnamnesisMobileToolbarMetrics());
  }
  anamnesisMobileToolbarState.lastScrollY = currentY;
}

function initAnamnesisMobileToolbar(){
  const reveal = document.getElementById("anamnesis-toolbar-reveal");
  const collapse = document.getElementById("anamnesis-toolbar-collapse");
  const toolsToggle = document.getElementById("anamnesis-mobile-tools-toggle");
  if(reveal && !reveal.dataset.bound){
    reveal.dataset.bound = "1";
    reveal.addEventListener("click", ()=>{
      syncAnamnesisMobileToolbar({ forceExpanded: true });
    });
  }
  if(collapse && !collapse.dataset.bound){
    collapse.dataset.bound = "1";
    collapse.addEventListener("click", ()=>{
      syncAnamnesisMobileToolbar({ forceCollapsed: true });
    });
  }
  if(toolsToggle && !toolsToggle.dataset.bound){
    toolsToggle.dataset.bound = "1";
    toolsToggle.addEventListener("click", ()=>{
      setAnamnesisPhoneToolsOpen(!anamnesisPhoneToolsOpen);
    });
  }
  if(anamnesisMobileToolbarState.initialized) return;
  anamnesisMobileToolbarState.initialized = true;
  anamnesisMobileToolbarState.lastScrollY = getAnamnesisScrollTop();
  const scrollHost = getAnamnesisScrollHost();
  anamnesisMobileToolbarState.scrollHost = scrollHost;
  if(scrollHost){
    scrollHost.addEventListener("scroll", ()=> syncAnamnesisMobileToolbar(), { passive: true });
  }
  window.addEventListener("scroll", ()=> syncAnamnesisMobileToolbar(), { passive: true });
  window.addEventListener("resize", ()=> syncAnamnesisMobileToolbar());
  window.addEventListener("orientationchange", ()=> syncAnamnesisMobileToolbar());
}

function normalizeAnamnesisLayoutMode(raw){
  const value = String(raw || "").trim().toLowerCase();
  if(value === "desktop") return "desktop";
  if(value === "tablet" || value === "phone" || value === "mobile") return "phone";
  return detectAnamnesisScreenFit();
}

function normalizeAnamnesisInputMode(raw){
  return String(raw || "").trim().toLowerCase() === "pen" ? "pen" : "keyboard";
}

function detectAnamnesisScreenFit(){
  const width = Math.round(window.visualViewport && window.visualViewport.width ? window.visualViewport.width : window.innerWidth || 0);
  if(width <= 760) return "phone";
  if(width <= 1180) return "phone";
  return "desktop";
}

function getResolvedAnamnesisLayoutMode(){
  return normalizeAnamnesisLayoutMode(anamnesisLayoutMode);
}

function canPreferStylusInput(){
  try{
    return Number(navigator.maxTouchPoints || 0) > 0 || !!(window.matchMedia && window.matchMedia("(pointer: coarse)").matches);
  }catch(e){
    return false;
  }
}

function isAnamnesisTextEntry(el){
  if(el instanceof HTMLTextAreaElement) return true;
  if(!(el instanceof HTMLInputElement)) return false;
  const type = String(el.type || "text").toLowerCase();
  return !["checkbox", "radio", "button", "submit", "reset", "range", "color", "file", "hidden", "date", "datetime-local", "time", "month", "week"].includes(type);
}

function refreshAnamnesisInputMode(){
  const screen = document.getElementById("screen-anamnesis");
  if(!screen) return;
  screen.dataset.anamInputMode = anamnesisInputMode;
  screen.querySelectorAll("input, textarea").forEach(el=>{
    if(!(el instanceof HTMLElement) || !isAnamnesisTextEntry(el)) return;
    el.classList.toggle("anamnesis-pen-input", anamnesisInputMode === "pen");
    el.classList.toggle("anamnesis-pen-textarea", anamnesisInputMode === "pen" && el instanceof HTMLTextAreaElement);
    if(!el.dataset.anamOriginalInputmode){
      el.dataset.anamOriginalInputmode = el.getAttribute("inputmode") || "";
    }
    if(el.dataset.anamOriginalInputmode){
      el.setAttribute("inputmode", el.dataset.anamOriginalInputmode);
    } else {
      el.removeAttribute("inputmode");
    }
  });
}

function syncAnamnesisSettingsPlacement(){
  const editorCard = document.getElementById("anamnesis-editor-card");
  const mobileHeader = editorCard ? editorCard.querySelector(".anamnesis-mobile-header") : null;
  const toolbar = editorCard ? editorCard.querySelector(".anamnesis-patient-toolbar") : null;
  const editorScroll = editorCard ? editorCard.querySelector(".anamnesis-editor-scroll") : null;
  if(!editorCard || !mobileHeader || !toolbar || !editorScroll) return;
  if(isPhoneAnamnesisLayoutMode()){
    if(toolbar.parentElement !== mobileHeader){
      mobileHeader.appendChild(toolbar);
    }
    return;
  }
  if(toolbar.parentElement !== editorCard || toolbar.nextElementSibling !== editorScroll){
    editorCard.insertBefore(toolbar, editorScroll);
  }
}

function applyAnamnesisLayoutMode(){
  const screen = document.getElementById("screen-anamnesis");
  const select = document.getElementById("anamnesis-layout-mode");
  const resolved = getResolvedAnamnesisLayoutMode();
  if(screen) screen.dataset.anamLayout = resolved;
  if(select) select.value = anamnesisLayoutMode;
  syncAnamnesisSettingsPlacement();
  anamnesisPhoneRegistryVisible = !getActiveAnamnesisPatientRecord();
  setAnamnesisPhoneToolsOpen(false);
  syncAnamnesisMobileToolbar();
}

function setAnamnesisLayoutMode(mode, opts = {}){
  const { persist = true } = opts;
  anamnesisLayoutMode = normalizeAnamnesisLayoutMode(mode);
  if(persist){
    try{ localStorage.setItem(ANAMNESIS_LAYOUT_MODE_KEY, anamnesisLayoutMode); }catch(e){}
  }
  applyAnamnesisLayoutMode();
  updateAnamnesisEditorChrome(getActiveAnamnesisPatientRecord());
}

function setAnamnesisInputMode(mode, opts = {}){
  const { persist = true } = opts;
  anamnesisInputMode = normalizeAnamnesisInputMode(mode);
  const select = document.getElementById("anamnesis-input-mode");
  if(select) select.value = anamnesisInputMode;
  if(persist){
    try{ localStorage.setItem(ANAMNESIS_INPUT_MODE_KEY, anamnesisInputMode); }catch(e){}
  }
  refreshAnamnesisInputMode();
}

function initAnamnesisPreferences(){
  try{ anamnesisLayoutMode = normalizeAnamnesisLayoutMode(localStorage.getItem(ANAMNESIS_LAYOUT_MODE_KEY)); }catch(e){ anamnesisLayoutMode = detectAnamnesisScreenFit(); }
  try{ anamnesisInputMode = normalizeAnamnesisInputMode(localStorage.getItem(ANAMNESIS_INPUT_MODE_KEY)); }catch(e){ anamnesisInputMode = "keyboard"; }
  applyAnamnesisLayoutMode();
  refreshAnamnesisInputMode();
}

function getActiveAnamnesisForm(){
  if(activeAnamnesisTab === "psychiatry"){
    return document.getElementById("anamnesis-psychiatry-form");
  }
  if(activeAnamnesisTab === "pediatrics"){
    return document.getElementById("anamnesis-pediatrics-form");
  }
  if(activeAnamnesisTab === "obstetric") return document.getElementById("anamnesis-obstetric-form");
  return document.getElementById("anamnesis-form");
}

function normalizeAnamnesisType(rawType){
  const value = String(rawType || "").trim().toLowerCase();
  if(value === "psychiatry") return "psychiatric";
  if(value === "surgery") return "internal";
  if(value === "psychiatric" || value === "internal" || value === "pediatrics" || value === "obstetric") return value;
  return "internal";
}

function getAnamnesisFormTabByType(type){
  const normalized = normalizeAnamnesisType(type);
  if(normalized === "psychiatric") return "psychiatry";
  if(normalized === "pediatrics") return "pediatrics";
  if(normalized === "obstetric") return "obstetric";
  return "internal";
}

function getAnamnesisTypeLabel(type){
  const normalized = normalizeAnamnesisType(type);
  if(normalized === "psychiatric") return tOr("anamnesis_type_psychiatric", "Psychiatric");
  if(normalized === "pediatrics") return tOr("anamnesis_type_pediatrics", "Pediatrics");
  if(normalized === "obstetric") return tOr("anamnesis_type_obstetric", document.documentElement.lang === "sk" ? "Gynekológia a pôrodníctvo" : "Gynaecology & Obstetrics");
  return tOr("anamnesis_type_internal", "Internal/Surgery");
}

function isMeaningfulAnamnesisControlValue(control){
  if(!control || control.disabled || !control.name) return false;
  if(control.type === "hidden") return false;
  if(control.type === "checkbox" || control.type === "radio") return !!control.checked;
  return String(control.value ?? "").trim() !== "";
}

function hasNonSharedAnamnesisContent(form){
  if(!form) return false;
  const controls = form.querySelectorAll("input, textarea, select");
  for(const control of controls){
    if(ANAMNESIS_SHARED_FIELD_NAMES.includes(String(control.name || ""))) continue;
    if(isMeaningfulAnamnesisControlValue(control)) return true;
  }
  const notes = document.getElementById("anamnesis-notes-text");
  return !!(notes && String(notes.value || "").trim());
}

function settleAnamnesisTypeSwitchConfirmation(accepted){
  const pending = pendingAnamnesisTypeSwitch;
  if(!pending) return;
  pendingAnamnesisTypeSwitch = null;
  const modal = document.getElementById("anamnesis-type-switch-modal");
  if(modal){
    modal.classList.add("hidden");
    modal.setAttribute("aria-hidden", "true");
  }
  const typeInput = document.getElementById("anamnesis-patient-type");
  if(typeInput) typeInput.disabled = false;
  pending.resolve(!!accepted);
}

function requestAnamnesisTypeSwitchConfirmation(previousType, nextType){
  if(pendingAnamnesisTypeSwitch){
    settleAnamnesisTypeSwitchConfirmation(false);
  }
  const modal = document.getElementById("anamnesis-type-switch-modal");
  if(!modal) return Promise.resolve(window.confirm(tOr(
    "anamnesis_switch_workflow_warning",
    "Switching anamnesis type will keep Identification and Chief Complaint but clear the remaining answers and notes."
  )));

  const fromEl = document.getElementById("anamnesis-type-switch-from");
  const toEl = document.getElementById("anamnesis-type-switch-to");
  if(fromEl) fromEl.textContent = getAnamnesisTypeLabel(previousType);
  if(toEl) toEl.textContent = getAnamnesisTypeLabel(nextType);
  modal.classList.remove("hidden");
  modal.setAttribute("aria-hidden", "false");
  const typeInput = document.getElementById("anamnesis-patient-type");
  if(typeInput) typeInput.disabled = true;

  return new Promise(resolve => {
    pendingAnamnesisTypeSwitch = { resolve, previousType, nextType };
    requestAnimationFrame(()=>{
      const proceed = document.getElementById("anamnesis-type-switch-proceed");
      if(proceed && typeof proceed.focus === "function") proceed.focus();
    });
  });
}

const SHARED_PSYCHIATRY_FIELD_IDS = new Set([
  "psych_name",
  "psych_age",
  "psych_dob",
  "psych_address",
  "psych_admitted_when",
  "psych_admission_reason"
]);
const ANAMNESIS_SHARED_FIELD_NAMES = [
  "ident_full_name",
  "ident_dob",
  "ident_age",
  "ident_sex",
  "ident_city",
  "ident_admitted",
  "chief_complaint"
];
const PEDIATRICS_PRENATAL_ROWS = [
  { label: "Planned pregnancy", key: "ped_planned_pregnancy" },
  { label: "Regular prenatal care", key: "ped_regular_prenatal_care" },
  { label: "Bleeding / spotting", key: "ped_bleeding_spotting" },
  { label: "Rubella during pregnancy", key: "ped_rubella_during_pregnancy" },
  { label: "Other maternal infection / fever", key: "ped_maternal_infection_fever" },
  { label: "Gestational diabetes", key: "ped_gestational_diabetes" },
  { label: "Hypertension / preeclampsia", key: "ped_hypertension_preeclampsia" },
  { label: "Kidney disease", key: "ped_kidney_disease" },
  { label: "Other maternal chronic disease", key: "ped_maternal_chronic_disease" },
  { label: "Abnormal prenatal screening / ultrasound", key: "ped_prenatal_screen_abnormal" },
  { label: "Fetal growth concern", key: "ped_fetal_growth_concern" },
  { label: "Premature contractions", key: "ped_premature_contractions" },
  { label: "Threatened miscarriage", key: "ped_threatened_miscarriage" },
  { label: "Drugs / alcohol / smoking", key: "ped_drugs_alcohol_smoking" },
  { label: "Medications / herbs used", key: "ped_medications_herbs_used" },
  { label: "Folate / prenatal vitamins", key: "ped_folate_vitamins" },
  { label: "Fertility treatment", key: "ped_fertility_treatment" }
];
const PEDIATRICS_IMMUNIZATION_ROWS = [
  { id: "hexa_1", label: "Hexavalent vaccine - 1st dose", labelKey: "ped_hexa_1", age: "3rd month (from 10th week of life)", ageKey: "ped_age_3rd_month_10th_week" },
  { id: "hexa_2", label: "Hexavalent vaccine - 2nd dose", labelKey: "ped_hexa_2", age: "5th month of life", ageKey: "ped_age_5th_month_life" },
  { id: "hexa_3", label: "Hexavalent vaccine - 3rd dose", labelKey: "ped_hexa_3", age: "11th month of life", ageKey: "ped_age_11th_month_life" },
  { id: "pcv_1", label: "PCV - 1st dose", labelKey: "ped_pcv_1", age: "3rd month of life", ageKey: "ped_age_3rd_month_life" },
  { id: "pcv_2", label: "PCV - 2nd dose", labelKey: "ped_pcv_2", age: "5th month of life", ageKey: "ped_age_5th_month_life" },
  { id: "pcv_3", label: "PCV - 3rd dose", labelKey: "ped_pcv_3", age: "11th month of life", ageKey: "ped_age_11th_month_life" },
  { id: "mmr_1", label: "MMR - 1st dose", labelKey: "ped_mmr_1", age: "15-18 months of life", ageKey: "ped_age_15_18_months" },
  { id: "mmr_2", label: "MMR - 2nd dose", labelKey: "ped_mmr_2", age: "5th year of life", ageKey: "ped_age_5th_year_life" },
  { id: "dtap_ipv_1", label: "Booster DTaP-IPV", labelKey: "ped_dtap_ipv_1", age: "6th year of life", ageKey: "ped_age_6th_year_life" },
  { id: "dtap_ipv_2", label: "DTaP-IPV booster 2", labelKey: "ped_dtap_ipv_2", age: "13th year of life", ageKey: "ped_age_13th_year_life" }
];
const PEDIATRICS_PMH_ROWS = [
  { label: "Varicella", key: "ped_varicella" }, { label: "Measles", key: "ped_measles" }, { label: "Mumps", key: "ped_mumps" }, { label: "Rubella", key: "ped_rubella" },
  { label: "Bronchitis / pneumonia", key: "ped_bronchitis_pneumonia" }, { label: "Otitis media (recurrent)", key: "ped_otitis_media_recurrent" },
  { label: "Asthma / wheezing", key: "ped_asthma_wheezing" }, { label: "Seizures", key: "ped_seizures" }, { label: "Anemia", key: "ped_anemia" }, { label: "UTI", key: "ped_uti" },
  { label: "Abdominal pain", key: "ped_abdominal_pain" }, { label: "Skin problems", key: "ped_skin_problems" },
  { label: "Other chronic disease", key: "ped_other_chronic_disease" }, { label: "Recurrent / unusual infections", key: "ped_recurrent_infections" },
  { label: "Neurodevelopmental diagnosis", key: "ped_neurodevelopmental_diagnosis" }, { label: "Serious injury / trauma", key: "ped_serious_injury" }
];
const PEDIATRICS_FAMILY_ROWS = [
  { label: "Allergies", key: "ped_allergies" }, { label: "Asthma", key: "ped_asthma_wheezing" }, { label: "Diabetes", key: "ped_diabetes" },
  { label: "Hypertension", key: "ped_hypertension" }, { label: "Heart disease", key: "ped_heart_disease" }, { label: "Thyroid disease", key: "ped_thyroid_disease" },
  { label: "Epilepsy", key: "ped_epilepsy" }, { label: "Cancer", key: "ped_cancer" }, { label: "Genetic disorders", key: "ped_genetic_disorders" },
  { label: "Congenital anomalies", key: "ped_family_congenital" }, { label: "Neurodevelopmental conditions", key: "ped_family_neurodevelopmental" },
  { label: "Sudden / unexplained young death", key: "ped_family_sudden_death" }, { label: "Consanguinity", key: "ped_family_consanguinity" },
  { label: "Recurrent miscarriage / stillbirth", key: "ped_family_pregnancy_loss" }
];
const PEDIATRICS_SOCIAL_ROWS = [
  { label: "Smoking in home", key: "ped_smoking_in_home" }, { label: "Pets or farm animals", key: "ped_pets_or_farm_animals" },
  { label: "School/daycare attendance", key: "ped_school_daycare_attendance" }, { label: "Behavioural issues at school", key: "ped_behavioural_issues_at_school" },
  { label: "Bullying / peer difficulties", key: "ped_bullying" }, { label: "Frequent school absence", key: "ped_school_absence" },
  { label: "Sleep concern", key: "ped_sleep_concern" }, { label: "Snoring / witnessed apnoea", key: "ped_snoring_apnoea" },
  { label: "Abroad recently (approx. last 1 year)", key: "ped_abroad_recently" }, { label: "Screen time >2 hours/day", key: "ped_screen_time_2h" },
  { label: "Physical activity <1 hour/day", key: "ped_physical_activity_1h" }, { label: "Sick contacts (family/school outbreaks)", key: "ped_sick_contacts" },
  { label: "Problems at home (e.g. domestic abuse)", key: "ped_problems_at_home" }, { label: "Other safety / safeguarding concern", key: "ped_safety_concern" }
];
const PEDIATRICS_SUBSTANCE_ROWS = [
  { label: "Coffee / dark tea", key: "ped_coffee_dark_tea" }, { label: "Smoking (vaping, cigarettes, etc.)", key: "ped_smoking_vaping" },
  { label: "Drinking (beer, spirits, etc.)", key: "ped_drinking" }, { label: "Drugs (substance abuse)", key: "ped_drugs_substance_abuse" }
];

function generateAnamnesisRecordId(){
  if(typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function"){
    return `anam:${crypto.randomUUID()}`;
  }
  return `anam:${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function parseAnamnesisAge(rawValue){
  if(rawValue === null || rawValue === undefined || rawValue === "") return null;
  const numeric = Number(rawValue);
  if(Number.isFinite(numeric) && numeric >= 0) return numeric;
  const match = String(rawValue).match(/\b(\d{1,3})\b/);
  if(!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function calculateAgeFromDob(rawDob){
  const value = String(rawDob || "").trim();
  if(!value) return null;
  const dob = new Date(value);
  if(Number.isNaN(dob.getTime())) return null;
  const today = new Date();
  let age = today.getFullYear() - dob.getFullYear();
  const monthDelta = today.getMonth() - dob.getMonth();
  if(monthDelta < 0 || (monthDelta === 0 && today.getDate() < dob.getDate())){
    age -= 1;
  }
  return age >= 0 ? age : null;
}

function syncAgeFromDob(form){
  if(!form) return;
  const dobField = form.elements.namedItem("ident_dob");
  const ageField = form.elements.namedItem("ident_age");
  if(!dobField || !ageField) return;
  const age = calculateAgeFromDob(dobField.value);
  if(age === null){
    if(!String(dobField.value || "").trim()) ageField.value = "";
    return;
  }
  ageField.value = String(age);
}

function normalizeAnamnesisDataByType(rawData, defaultType = "internal"){
  const normalizedType = normalizeAnamnesisType(defaultType);
  if(!rawData || typeof rawData !== "object" || Array.isArray(rawData)){
    return { internal: {}, psychiatric: {}, pediatrics: {}, obstetric: {} };
  }
  const hasBuckets = ["internal", "psychiatric", "pediatrics", "obstetric", "psychiatry", "surgery"].some(key => rawData[key] && typeof rawData[key] === "object");
  if(hasBuckets){
    return {
      internal: rawData.internal && typeof rawData.internal === "object" ? { ...rawData.internal } : {},
      psychiatric: rawData.psychiatric && typeof rawData.psychiatric === "object"
        ? { ...rawData.psychiatric }
        : (rawData.psychiatry && typeof rawData.psychiatry === "object" ? { ...rawData.psychiatry } : {}),
      pediatrics: rawData.pediatrics && typeof rawData.pediatrics === "object" ? { ...rawData.pediatrics } : {},
      obstetric: rawData.obstetric && typeof rawData.obstetric === "object" ? { ...rawData.obstetric } : {}
    };
  }
  return {
    internal: normalizedType === "internal" ? { ...rawData } : {},
    psychiatric: normalizedType === "psychiatric" ? { ...rawData } : {},
    pediatrics: normalizedType === "pediatrics" ? { ...rawData } : {},
    obstetric: normalizedType === "obstetric" ? { ...rawData } : {}
  };
}

function extractSharedAnamnesisFields(source){
  const out = {};
  const data = source && typeof source === "object" ? source : {};
  for(const key of ANAMNESIS_SHARED_FIELD_NAMES){
    if(key in data && data[key] !== undefined){
      out[key] = data[key];
    }
  }
  return out;
}

function mergeSharedFieldsIntoData(data, sharedFields){
  return {
    ...(data && typeof data === "object" ? data : {}),
    ...extractSharedAnamnesisFields(sharedFields)
  };
}

function collectSharedFieldsFromBuckets(buckets){
  return {
    ...extractSharedAnamnesisFields(buckets.internal),
    ...extractSharedAnamnesisFields(buckets.pediatrics),
    ...extractSharedAnamnesisFields(buckets.psychiatric),
    ...extractSharedAnamnesisFields(buckets.obstetric)
  };
}

function createPatientAnamnesisRecord(seed = {}){
  const type = normalizeAnamnesisType(seed.anamnesisType);
  const buckets = normalizeAnamnesisDataByType(seed.anamnesisData, type);
  const sharedFields = {
    ...collectSharedFieldsFromBuckets(buckets),
    ...extractSharedAnamnesisFields(seed.sharedFields)
  };
  const inferredName =
    seed.name ||
    sharedFields.ident_full_name ||
    buckets.internal?.ident_full_name ||
    buckets.pediatrics?.ident_full_name ||
    buckets.obstetric?.ident_full_name ||
    buckets.psychiatric?.ident_full_name ||
    buckets.psychiatric?.psych_name ||
    "";
  const inferredAge =
    seed.age ??
    sharedFields.ident_age ??
    buckets.internal?.ident_age ??
    buckets.pediatrics?.ident_age ??
    buckets.obstetric?.ident_age ??
    buckets.psychiatric?.ident_age ??
    buckets.psychiatric?.psych_age ??
    null;
  const inferredComplaint =
    seed.chiefComplaint ||
    sharedFields.chief_complaint ||
    buckets.internal?.chief_complaint ||
    buckets.pediatrics?.chief_complaint ||
    buckets.obstetric?.chief_complaint ||
    buckets.psychiatric?.chief_complaint ||
    buckets.psychiatric?.psych_admission_reason ||
    "";
  return {
    id: String(seed.id || generateAnamnesisRecordId()),
    name: String(inferredName || "").trim(),
    age: parseAnamnesisAge(inferredAge),
    anamnesisType: type,
    chiefComplaint: String(inferredComplaint || "").trim(),
    createdAt: String(seed.createdAt || nowIso()),
    updatedAt: String(seed.updatedAt || nowIso()),
    notes: String(seed.notes || "").trim(),
    sharedFields,
    anamnesisData: buckets
  };
}

function normalizeAnamnesisProfileState(rawState){
  const source = rawState && typeof rawState === "object" ? rawState : {};
  const rawRecords = Array.isArray(source.records)
    ? source.records
    : (Array.isArray(source.patients) ? source.patients : []);
  const records = rawRecords
    .map(record => createPatientAnamnesisRecord(record))
    .sort((a, b)=> String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  const requestedActiveId = String(
    source.activePatientId ||
    source.active_patient_id ||
    source.active_patient ||
    ""
  ).trim();
  return {
    records,
    activePatientId: records.some(record => record.id === requestedActiveId)
      ? requestedActiveId
      : (records[0] ? records[0].id : "")
  };
}

function mergeAnamnesisRegistryStates(localState, remoteState){
  const local = normalizeAnamnesisProfileState(localState);
  const remote = normalizeAnamnesisProfileState(remoteState);
  const byId = new Map();
  for(const record of remote.records){
    byId.set(record.id, createPatientAnamnesisRecord(record));
  }
  for(const record of local.records){
    const hit = byId.get(record.id);
    if(!hit){
      byId.set(record.id, createPatientAnamnesisRecord(record));
      continue;
    }
    const localTs = profileTimeMs(record.updatedAt || record.createdAt);
    const remoteTs = profileTimeMs(hit.updatedAt || hit.createdAt);
    byId.set(record.id, createPatientAnamnesisRecord(localTs >= remoteTs ? record : hit));
  }
  const records = [...byId.values()].sort((a, b)=> String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  const localActiveId = String(local.activePatientId || "").trim();
  const remoteActiveId = String(remote.activePatientId || "").trim();
  const activePatientId = records.some(record => record.id === localActiveId)
    ? localActiveId
    : (records.some(record => record.id === remoteActiveId) ? remoteActiveId : (records[0] ? records[0].id : ""));
  return {
    records,
    activePatientId
  };
}

function getAnamnesisPatientRecordById(id){
  return anamnesisPatientRecords.find(record => record.id === id) || null;
}

function getActiveAnamnesisPatientRecord(){
  return getAnamnesisPatientRecordById(activeAnamnesisPatientId);
}

function getAnamnesisRecordSummary(record){
  const shared = extractSharedAnamnesisFields(record ? record.sharedFields : null);
  const name = getAnamnesisRecordDisplayName(record);
  const type = getAnamnesisTypeLabel(record ? record.anamnesisType : "");
  const age = Number.isFinite(record && (record.age ?? parseAnamnesisAge(shared.ident_age))) ? String(record.age ?? parseAnamnesisAge(shared.ident_age)) : tOr("anamnesis_age_na", "Age n/a");
  const buckets = normalizeAnamnesisDataByType(record ? record.anamnesisData : null, record ? record.anamnesisType : "internal");
  const formComplaint =
    shared.chief_complaint ||
    buckets.internal?.chief_complaint ||
    buckets.pediatrics?.chief_complaint ||
    buckets.psychiatric?.chief_complaint ||
    "";
  const complaint = String(record && record.chiefComplaint ? record.chiefComplaint : (formComplaint || tOr("anamnesis_no_chief_complaint", "No chief complaint"))).trim();
  return `${name} | ${type} | ${age} | ${complaint}`;
}

function getAnamnesisMetaInputValue(id){
  const el = document.getElementById(id);
  return el ? String(el.value || "").trim() : "";
}

function withAnamnesisSyncLock(callback){
  anamnesisSyncLock = true;
  try{
    callback();
  }finally{
    anamnesisSyncLock = false;
  }
}

function normalizePsychiatryFieldType(rawType){
  const type = String(rawType || "").trim().toLowerCase();
  if(type === "text" || type === "textarea" || type === "checkbox" || type === "radio" || type === "select") return type;
  return "";
}

function normalizePsychiatryCsvRows(rawRows){
  if(!rawRows || rawRows.length === 0) return [];
  const headers = (rawRows[0] || []).map(h=>String(h || "").replace(/^\uFEFF/, "").trim());
  const expectedCols = headers.length;
  const out = [];
  for(let i=1;i<rawRows.length;i++){
    const row = rawRows[i] || [];
    if(row.length === 0 || row.every(v=>!String(v || "").trim())) continue;
    let normalized = row.slice();
    if(normalized.length > expectedCols){
      const head = normalized.slice(0, 5);
      const fieldLabel = normalized.slice(5, normalized.length - 3).join(", ").trim();
      const tail = normalized.slice(normalized.length - 3);
      normalized = [...head, fieldLabel, ...tail];
    }
    while(normalized.length < expectedCols) normalized.push("");
    const obj = {};
    for(let j=0;j<headers.length;j++){
      obj[headers[j]] = String(normalized[j] || "").trim();
    }
    const parsedType = normalizePsychiatryFieldType(obj.field_type);
    if(parsedType){
      obj.field_type = parsedType;
    } else {
      const fallbackType = normalizePsychiatryFieldType(obj.description);
      if(fallbackType){
        const merged = [obj.field_label, obj.field_type, obj.options].map(v=>String(v || "").trim()).filter(Boolean);
        obj.field_label = merged.join(", ");
        obj.field_type = fallbackType;
        obj.options = "";
        obj.description = "";
      } else {
        obj.field_type = "text";
      }
    }
    out.push(obj);
  }
  return out;
}

async function loadPsychiatryAnamnesisRows(){
  if(Array.isArray(psychiatryAnamnesisRows) && psychiatryAnamnesisRows.length > 0){
    return psychiatryAnamnesisRows;
  }
  const candidates = [
    resolveBundledDataUrl("app_language/anamnesis_psychiatry.csv"),
    "data/app_language/anamnesis_psychiatry.csv",
    resolveBundledDataUrl("anamnesis_psychiatry.csv")
  ];
  let parsed = null;
  let lastErr = null;
  for(const path of candidates){
    try{
      const txt = await loadFile(path);
      if(!String(txt || "").trim()) continue;
      parsed = parseCSVLines(txt);
      if(parsed.length > 1) break;
    }catch(e){
      lastErr = e;
    }
  }
  if(!parsed || parsed.length <= 1){
    if(lastErr) throw lastErr;
    throw new Error("Psychiatry anamnesis CSV could not be loaded");
  }
  psychiatryAnamnesisRows = normalizePsychiatryCsvRows(parsed);
  return psychiatryAnamnesisRows;
}

function parsePsychiatryOptions(raw){
  return String(raw || "").split("|").map(v=>v.trim()).filter(Boolean);
}

function normalizePsychiatryExplanationKey(text){
  return String(text || "").replace(/\s+/g, " ").trim();
}

function getPsychiatryExplanation(termText){
  const key = normalizePsychiatryExplanationKey(termText);
  if(!key) return null;
  return psychiatryTermExplanations.get(key) || null;
}

function normalizePsychiatryInlineExplanation(raw){
  const text = String(raw || "").trim();
  if(!text) return null;
  return { en: text, sk: "" };
}

async function loadPsychiatryTermExplanations(){
  if(psychiatryTermExplanationsLoaded) return psychiatryTermExplanations;
  psychiatryTermExplanations.clear();
  psychiatryTermExplanationsLoaded = true;
  try{
    const candidates = ANAMNESIS_DICTIONARY_CANDIDATE_GROUPS[0] || [];
    let parsed = null;
    let lastErr = null;
    for(const path of candidates){
      try{
        const txt = await loadFile(path);
        if(!String(txt || "").trim()) continue;
        const rows = parseCSVLines(txt);
        if(rows.length < 2) continue;
        const headers = (rows[0] || []).map(h=>String(h || "").replace(/^\uFEFF/, "").trim().toLowerCase());
        if(headers.includes("section") && headers.includes("item_type") && headers.includes("label_en") && headers.includes("label_sk")){
          parsed = rows;
          break;
        }
      }catch(e){
        lastErr = e;
      }
    }
    if(!parsed){
      if(lastErr) console.warn("Psychiatry explanations load failed:", lastErr.message || lastErr);
      return psychiatryTermExplanations;
    }
    const headers = (parsed[0] || []).map(h=>String(h || "").replace(/^\uFEFF/, "").trim().toLowerCase());
    const idxSection = headers.indexOf("section");
    const idxItemType = headers.indexOf("item_type");
    const idxEn = headers.indexOf("label_en");
    const idxSk = headers.indexOf("label_sk");
    if(idxSection < 0 || idxItemType < 0 || idxEn < 0 || idxSk < 0) return psychiatryTermExplanations;

    for(let i=1;i<parsed.length;i++){
      const row = parsed[i] || [];
      const section = String(row[idxSection] || "").trim().toLowerCase();
      if(section !== "explanations") continue;
      const term = normalizePsychiatryExplanationKey(row[idxItemType]);
      if(!term) continue;
      const en = String(row[idxEn] || "").trim();
      const sk = String(row[idxSk] || "").trim();
      if(!en && !sk) continue;
      psychiatryTermExplanations.set(term, { en, sk });
    }
  }catch(e){
    console.warn("Psychiatry explanations parse failed:", e.message || e);
  }
  return psychiatryTermExplanations;
}

function closePsychiatryHelpPopover(){
  if(psychiatryHelpActiveButton){
    psychiatryHelpActiveButton.setAttribute("aria-expanded", "false");
  }
  if(psychiatryHelpPopoverEl){
    psychiatryHelpPopoverEl.classList.add("hidden");
    psychiatryHelpPopoverEl.setAttribute("aria-hidden", "true");
  }
  psychiatryHelpActiveButton = null;
  psychiatryHelpActiveAnchor = null;
}

function positionPsychiatryHelpPopover(anchor){
  if(!psychiatryHelpPopoverEl || !anchor) return;
  const margin = 8;
  const gap = 8;
  psychiatryHelpPopoverEl.style.visibility = "hidden";
  psychiatryHelpPopoverEl.classList.remove("hidden");
  psychiatryHelpPopoverEl.setAttribute("aria-hidden", "false");

  const anchorRect = anchor.getBoundingClientRect();
  const popRect = psychiatryHelpPopoverEl.getBoundingClientRect();
  let left = anchorRect.left + (anchorRect.width / 2) - (popRect.width / 2);
  const maxLeft = window.innerWidth - popRect.width - margin;
  left = Math.max(margin, Math.min(left, Math.max(margin, maxLeft)));

  let top = anchorRect.top - popRect.height - gap;
  let placement = "top";
  if(top < margin){
    top = anchorRect.bottom + gap;
    placement = "bottom";
  }
  psychiatryHelpPopoverEl.style.left = `${Math.round(left)}px`;
  psychiatryHelpPopoverEl.style.top = `${Math.round(Math.max(margin, top))}px`;
  psychiatryHelpPopoverEl.dataset.placement = placement;
  psychiatryHelpPopoverEl.style.visibility = "visible";
}

function ensurePsychiatryHelpPopover(){
  if(psychiatryHelpPopoverEl) return psychiatryHelpPopoverEl;
  const pop = document.createElement("div");
  pop.id = PSY_HELP_POPOVER_ID;
  pop.className = "help-popover hidden";
  pop.setAttribute("role", "tooltip");
  pop.setAttribute("aria-hidden", "true");
  document.body.appendChild(pop);
  psychiatryHelpPopoverEl = pop;

  document.addEventListener("click", (e)=>{
    if(!psychiatryHelpPopoverEl || psychiatryHelpPopoverEl.classList.contains("hidden")) return;
    const target = e.target;
    if(psychiatryHelpPopoverEl.contains(target)) return;
    if(psychiatryHelpActiveButton && psychiatryHelpActiveButton.contains(target)) return;
    closePsychiatryHelpPopover();
  });
  document.addEventListener("keydown", (e)=>{
    if(e.key === "Escape") closePsychiatryHelpPopover();
  });
  window.addEventListener("resize", ()=>{
    if(psychiatryHelpActiveAnchor) positionPsychiatryHelpPopover(psychiatryHelpActiveAnchor);
  });
  window.addEventListener("scroll", ()=>{
    if(psychiatryHelpActiveAnchor) positionPsychiatryHelpPopover(psychiatryHelpActiveAnchor);
  }, true);
  return psychiatryHelpPopoverEl;
}

function openPsychiatryHelpPopover(button, anchor, termText, explanation){
  const pop = ensurePsychiatryHelpPopover();
  if(!pop || !button || !anchor || !explanation) return;
  pop.innerHTML = "";

  const term = document.createElement("div");
  term.className = "help-popover-term";
  term.textContent = termText;
  pop.appendChild(term);

  const enText = String(explanation.en || "").trim();
  const skText = String(explanation.sk || "").trim();
  if(enText){
    const en = document.createElement("div");
    en.className = "help-popover-line";
    en.textContent = enText;
    pop.appendChild(en);
  }
  if(skText){
    const sk = document.createElement("div");
    sk.className = "help-popover-line";
    sk.textContent = `SK: ${skText}`;
    pop.appendChild(sk);
  }

  if(psychiatryHelpActiveButton && psychiatryHelpActiveButton !== button){
    psychiatryHelpActiveButton.setAttribute("aria-expanded", "false");
  }
  psychiatryHelpActiveButton = button;
  psychiatryHelpActiveAnchor = anchor;
  button.setAttribute("aria-expanded", "true");
  button.setAttribute("aria-controls", PSY_HELP_POPOVER_ID);
  positionPsychiatryHelpPopover(anchor);
}

function togglePsychiatryHelpPopover(button, termText, explanationOverride = null){
  const explanation = explanationOverride || getPsychiatryExplanation(termText);
  if(!explanation) return;
  const anchor = button.closest(".anam-help-term") || button;
  const isOpen = psychiatryHelpActiveButton === button && psychiatryHelpPopoverEl && !psychiatryHelpPopoverEl.classList.contains("hidden");
  if(isOpen){
    closePsychiatryHelpPopover();
    return;
  }
  openPsychiatryHelpPopover(button, anchor, normalizePsychiatryExplanationKey(termText), explanation);
}

function renderTermWithHelp(termText, opts = {}){
  const normalized = normalizePsychiatryExplanationKey(termText);
  const wrap = document.createElement("span");
  wrap.className = "anam-help-term";
  const term = document.createElement("span");
  term.className = "anam-help-term-text";
  term.textContent = normalized;
  wrap.appendChild(term);

  const inlineExplanation = normalizePsychiatryInlineExplanation(opts.description);
  const explanation = inlineExplanation || getPsychiatryExplanation(normalized);
  if(!explanation) return wrap;

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "help-icon";
  btn.textContent = "?";
  btn.setAttribute("aria-label", `Show explanation for ${normalized}`);
  btn.setAttribute("aria-haspopup", "dialog");
  btn.setAttribute("aria-controls", PSY_HELP_POPOVER_ID);
  btn.setAttribute("aria-expanded", "false");
  btn.addEventListener("click", (e)=>{
    e.preventDefault();
    e.stopPropagation();
    togglePsychiatryHelpPopover(btn, normalized, explanation);
  });
  wrap.appendChild(btn);
  return wrap;
}

function formatPsychiatryOptionLabel(value){
  const cleaned = String(value || "").trim().replace(/_/g, " ");
  if(!cleaned) return "";
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function normalizePsychiatryRole(rawRole){
  const role = String(rawRole || "").trim().toLowerCase();
  if(role === "clinician" || role === "patient" || role === "question" || role === "include") return role;
  return "";
}

function inferPsychiatryFieldRole(field){
  const explicit = normalizePsychiatryRole(field.description);
  if(explicit) return explicit;
  const groupName = String(field.group_name || "").toLowerCase();
  const groupId = String(field.group_id || "").toLowerCase();
  const label = String(field.field_label || "").trim();
  if(groupName.includes("question") || groupId.includes("question")) return "patient";
  if(label.endsWith("?")) return "patient";
  if((normalizePsychiatryFieldType(field.field_type) || "text") === "checkbox") return "clinician";
  return "patient";
}

function isClinicianRole(field){
  return inferPsychiatryFieldRole(field) === "clinician";
}

function parsePsychiatrySectionNumber(sectionId){
  const m = String(sectionId || "").match(/(\d+)/);
  return m ? Number(m[1]) : NaN;
}

function buildPsychiatryCheckboxLabel(field, opts = {}){
  const name = String(field.field_id || "").trim();
  const labelText = String(field.field_label || name || "").trim();
  const description = String(field.description || "").trim();
  const label = document.createElement("label");
  label.className = "anam-psych-checkbox-label";
  const input = document.createElement("input");
  input.type = "checkbox";
  input.name = name;
  if(opts.clinician) label.classList.add("anam-psych-clinician");
  label.appendChild(input);
  const textWrap = renderTermWithHelp(labelText, { description });
  if(opts.clinician) textWrap.classList.add("anam-psych-clinician");
  label.appendChild(textWrap);
  return label;
}

function buildPsychiatryAnamnesisField(field, opts = {}){
  const type = normalizePsychiatryFieldType(field.field_type) || "text";
  const name = String(field.field_id || "").trim();
  const labelText = String(field.field_label || name || "").trim();
  const description = String(field.description || "").trim();
  const options = parsePsychiatryOptions(field.options);

  const wrap = document.createElement("div");
  wrap.className = "anam-field anam-psych-field";
  if(opts.compact) wrap.classList.add("anam-psych-field-compact");

  const clinician = isClinicianRole(field);

  if(type === "checkbox"){
    wrap.classList.add("anam-psych-checkbox-field");
    wrap.appendChild(buildPsychiatryCheckboxLabel(field, { clinician }));
    return wrap;
  }

  const visibleLabel = document.createElement("div");
  visibleLabel.className = "anam-psych-field-label";
  const helpDescription = description && !normalizePsychiatryRole(description) ? description : "";
  visibleLabel.appendChild(renderTermWithHelp(labelText, { description: helpDescription }));
  if(clinician) visibleLabel.classList.add("anam-psych-clinician");
  wrap.appendChild(visibleLabel);

  if(type === "radio"){
    const row = document.createElement("div");
    row.className = "anam-row anam-psych-radio-row";
    const radioOptions = options.length > 0 ? options : ["yes", "no"];
    for(const option of radioOptions){
      const label = document.createElement("label");
      const input = document.createElement("input");
      input.type = "radio";
      input.name = name;
      input.value = option;
      label.appendChild(input);
      label.appendChild(document.createTextNode(" " + formatPsychiatryOptionLabel(option)));
      if(clinician) label.classList.add("anam-psych-clinician");
      row.appendChild(label);
    }
    wrap.appendChild(row);
    wrap.classList.add("anam-psych-full");
  } else if(type === "select"){
    const select = document.createElement("select");
    select.name = name;
    const empty = document.createElement("option");
    empty.value = "";
    empty.textContent = "Select...";
    select.appendChild(empty);
    if(clinician) select.classList.add("anam-psych-clinician");
    for(const option of options){
      const opt = document.createElement("option");
      opt.value = option;
      opt.textContent = formatPsychiatryOptionLabel(option);
      select.appendChild(opt);
    }
    wrap.appendChild(select);
  } else if(type === "textarea"){
    const input = document.createElement("textarea");
    input.name = name;
    input.placeholder = opts.prompt ? "Optional response notes" : "Add notes...";
    if(clinician) input.classList.add("anam-psych-clinician");
    wrap.appendChild(input);
    wrap.classList.add("anam-psych-full");
  } else {
    const input = document.createElement("input");
    input.type = "text";
    input.name = name;
    input.placeholder = opts.prompt ? "Optional response notes" : "Enter value...";
    if(clinician) input.classList.add("anam-psych-clinician");
    wrap.appendChild(input);
  }

  return wrap;
}

function buildSharedIdentificationSection(){
  const section = document.createElement("div");
  section.className = "anam-section";
  const heading = document.createElement("h3");
  heading.textContent = "1. Identification";
  section.appendChild(heading);

  const grid = document.createElement("div");
  grid.className = "anam-grid";

  const fullName = document.createElement("input");
  fullName.name = "ident_full_name";
  fullName.placeholder = "Full name";
  grid.appendChild(fullName);

  const dob = document.createElement("input");
  dob.name = "ident_dob";
  dob.type = "date";
  dob.placeholder = "Date of birth";
  grid.appendChild(dob);

  const age = document.createElement("input");
  age.name = "ident_age";
  age.type = "number";
  age.min = "0";
  age.step = "1";
  age.placeholder = "Age";
  grid.appendChild(age);

  const sexRow = document.createElement("div");
  sexRow.className = "anam-row";
  const sexLabel = document.createElement("span");
  sexLabel.textContent = "Sex";
  sexRow.appendChild(sexLabel);
  ["male", "female"].forEach(value=>{
    const label = document.createElement("label");
    const input = document.createElement("input");
    input.type = "radio";
    input.name = "ident_sex";
    input.value = value;
    label.appendChild(input);
    label.appendChild(document.createTextNode(value === "male" ? " Male" : " Female"));
    sexRow.appendChild(label);
  });
  grid.appendChild(sexRow);

  const city = document.createElement("input");
  city.name = "ident_city";
  city.placeholder = "Address (City)";
  grid.appendChild(city);

  section.appendChild(grid);
  return section;
}

function buildSharedChiefComplaintSection(){
  const section = document.createElement("div");
  section.className = "anam-section";
  const heading = document.createElement("h3");
  heading.textContent = "2. Chief Complaint";
  section.appendChild(heading);

  const admitted = document.createElement("input");
  admitted.name = "ident_admitted";
  admitted.type = "datetime-local";
  admitted.placeholder = "Admitted on (date/time)";
  section.appendChild(admitted);

  const complaint = document.createElement("textarea");
  complaint.name = "chief_complaint";
  complaint.placeholder = "Main reason for admission (caregiver's / patient's words)";
  section.appendChild(complaint);

  return section;
}

function buildYesNoNotesTable(sectionTitle, rows, prefix, opts = {}){
  const section = document.createElement("div");
  section.className = "anam-section";
  const heading = document.createElement("h3");
  heading.textContent = sectionTitle;
  if(opts.headingKey) heading.dataset.anamKey = opts.headingKey;
  section.appendChild(heading);
  if(opts.caption){
    const caption = document.createElement("p");
    caption.className = "muted";
    caption.textContent = opts.caption;
    if(opts.captionKey) caption.dataset.anamKey = opts.captionKey;
    section.appendChild(caption);
  }
  const table = document.createElement("table");
  table.className = "anam-table";
  table.innerHTML = "<thead><tr><th data-anam-key=\"ped_question\">Question</th><th data-anam-key=\"ped_yes\">Yes</th><th data-anam-key=\"ped_no\">No</th><th data-anam-key=\"anam_notes\">Notes</th></tr></thead>";
  const body = document.createElement("tbody");
  rows.forEach((rowDef, index)=>{
    const label = typeof rowDef === "string" ? rowDef : rowDef.label;
    const rowKey = rowDef && typeof rowDef === "object" ? rowDef.key : "";
    const slug = String(label).toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || `item_${index+1}`;
    const tr = document.createElement("tr");
    const labelCell = document.createElement("td");
    labelCell.textContent = label;
    if(rowKey) labelCell.dataset.anamKey = rowKey;
    const yesCell = document.createElement("td");
    yesCell.innerHTML = `<input type="radio" name="${prefix}_${slug}" value="yes" />`;
    const noCell = document.createElement("td");
    noCell.innerHTML = `<input type="radio" name="${prefix}_${slug}" value="no" />`;
    const notesCell = document.createElement("td");
    const notesInput = document.createElement("input");
    notesInput.name = `${prefix}_${slug}_notes`;
    notesInput.placeholder = "Notes";
    notesInput.dataset.anamKey = "anam_notes";
    notesCell.appendChild(notesInput);
    tr.append(labelCell, yesCell, noCell, notesCell);
    body.appendChild(tr);
  });
  table.appendChild(body);
  section.appendChild(table);
  return section;
}

function buildPediatricsImmunizationSection(){
  const section = document.createElement("div");
  section.className = "anam-section";
  const heading = document.createElement("h3");
  heading.textContent = "8. Immunization History";
  heading.dataset.anamKey = "ped_n_8_immunization";
  section.appendChild(heading);
  const table = document.createElement("table");
  table.className = "anam-table";
  table.innerHTML = "<thead><tr><th data-anam-key=\"ped_vaccine_immunization\">Vaccine / Immunization</th><th data-anam-key=\"ped_recommended_age\">Recommended age</th><th data-anam-key=\"ped_date_given\">Date given</th><th data-anam-key=\"ped_given\">Given</th><th data-anam-key=\"ped_notes_reaction\">Notes / Reaction</th></tr></thead>";
  const body = document.createElement("tbody");
  for(const row of PEDIATRICS_IMMUNIZATION_ROWS){
    const tr = document.createElement("tr");
    const vaccineCell = document.createElement("td");
    vaccineCell.textContent = row.label;
    vaccineCell.dataset.anamKey = row.labelKey;
    const ageCell = document.createElement("td");
    ageCell.textContent = row.age;
    if(row.ageKey) ageCell.dataset.anamKey = row.ageKey;
    const dateCell = document.createElement("td");
    dateCell.innerHTML = `<input name="ped_immun_${row.id}_date" />`;
    const givenCell = document.createElement("td");
    const select = document.createElement("select");
    select.name = `ped_immun_${row.id}_given`;
    select.innerHTML = `<option value=""></option><option value="yes" data-anam-key="ped_yes">Yes</option><option value="no" data-anam-key="ped_no">No</option>`;
    givenCell.appendChild(select);
    const notesCell = document.createElement("td");
    const notesInput = document.createElement("input");
    notesInput.name = `ped_immun_${row.id}_notes`;
    notesInput.placeholder = "Notes";
    notesInput.dataset.anamKey = "anam_notes";
    notesCell.appendChild(notesInput);
    tr.append(vaccineCell, ageCell, dateCell, givenCell, notesCell);
    body.appendChild(tr);
  }
  table.appendChild(body);
  section.appendChild(table);
  const statusRow = document.createElement("div");
  statusRow.className = "anam-row";
  statusRow.innerHTML = `<span data-anam-key="ped_vaccination_status">Vaccination status</span>
    <label data-anam-key="ped_up_to_date"><input type="radio" name="ped_immun_status" value="up_to_date" /> Up to date</label>
    <label data-anam-key="ped_incomplete_delayed"><input type="radio" name="ped_immun_status" value="incomplete" /> Incomplete / Delayed</label>
    <label data-anam-key="ped_unknown"><input type="radio" name="ped_immun_status" value="unknown" /> Unknown</label>`;
  section.appendChild(statusRow);
  const notes = document.createElement("textarea");
  notes.name = "ped_immun_notes";
  notes.placeholder = "Immunization notes";
  notes.dataset.anamKey = "ped_immunization_notes";
  section.appendChild(notes);
  const adverseRow = document.createElement("div");
  adverseRow.className = "anam-row";
  adverseRow.innerHTML = `<span data-anam-key="ped_history_adverse_vaccine_reactions">History of adverse vaccine reactions</span>
    <label data-anam-key="ped_yes"><input type="radio" name="ped_immun_adverse" value="yes" /> Yes</label>
    <label data-anam-key="ped_no"><input type="radio" name="ped_immun_adverse" value="no" /> No</label>`;
  section.appendChild(adverseRow);
  const adverseNotes = document.createElement("textarea");
  adverseNotes.name = "ped_immun_adverse_notes";
  adverseNotes.placeholder = "If yes, details";
  adverseNotes.dataset.anamKey = "ped_if_yes_details";
  section.appendChild(adverseNotes);
  return section;
}

function buildPediatricsReferenceSection(){
  const section = document.createElement("details");
  section.className = "anam-section";
  section.open = true;
  section.innerHTML = `
    <summary><strong>16. Values of vital signs</strong></summary>
    <table class="anam-table">
      <thead><tr><th>Measure</th><th>Age group</th><th>Reference</th></tr></thead>
      <tbody>
        <tr><td>Heart rate</td><td>Newborn / Infant / Toddler / Preschool / School-age / Adolescent</td><td>100-160 / 100-150 / 90-140 / 80-120 / 70-110 / 60-100 per min</td></tr>
        <tr><td>Respiratory rate</td><td>Newborn / Infant / Toddler / Preschool / School-age / Adolescent</td><td>30-60 / 30-50 / 24-40 / 22-34 / 18-30 / 12-20 per min</td></tr>
        <tr><td>Blood pressure</td><td>Newborn / Infant / Toddler / Preschool / School-age / Adolescent</td><td>60-90/30-60, 80-100/55-65, 90-105/55-70, 95-110/60-75, 100-120/60-80, 110-130/65-85</td></tr>
        <tr><td>Oxygen saturation</td><td>Normal / Mild / Moderate / Severe hypoxemia</td><td>&ge;95%, 92-94%, 89-91%, &lt;89%</td></tr>
        <tr><td>Temperature</td><td>Normal / Low-grade / Fever / High fever / Hyperpyrexia / Hypothermia</td><td>36.5-37.5, 37.6-38.0, &gt;38.0, &gt;39.0, &gt;40.0, &lt;35.9 C</td></tr>
      </tbody>
    </table>
    <table class="anam-table">
      <thead><tr><th>Head circumference</th><th>Boys (cm)</th><th>Girls (cm)</th></tr></thead>
      <tbody>
        <tr><td>Newborn / 1 / 2 / 3 / 6 / 9 months</td><td>33-37 / 35-39 / 37-41 / 38-42 / 41-45 / 43-47</td><td>32-36 / 34-38 / 36-40 / 37-41 / 40-44 / 42-46</td></tr>
        <tr><td>12 / 18 / 24 months / 3 / 4 / 5 years</td><td>44-48 / 45-49.5 / 46-50 / 47-51 / 48-52 / 49-53</td><td>43-47 / 44-48.5 / 45-49 / 46-50 / 47-51 / 48-52</td></tr>
      </tbody>
    </table>
    <table class="anam-table">
      <thead><tr><th>WHO growth references 0-5 years</th><th>P3</th><th>P50</th><th>P97</th></tr></thead>
      <tbody>
        <tr><td>Boys weight (birth / 12m / 24m / 5y)</td><td>2.5 / 7.8 / 9.4 / 13.3 kg</td><td>3.3 / 9.6 / 12.2 / 18.3 kg</td><td>4.4 / 11.8 / 15.0 / 24.2 kg</td></tr>
        <tr><td>Girls weight (birth / 12m / 24m / 5y)</td><td>2.4 / 7.3 / 8.9 / 13.0 kg</td><td>3.2 / 8.9 / 11.5 / 17.4 kg</td><td>4.2 / 11.1 / 14.3 / 23.2 kg</td></tr>
        <tr><td>Boys height (birth / 12m / 24m / 5y)</td><td>46.3 / 68.9 / 78.3 / 98.7 cm</td><td>49.9 / 74.0 / 86.4 / 110.0 cm</td><td>53.4 / 79.3 / 94.2 / 121.3 cm</td></tr>
        <tr><td>Girls height (birth / 12m / 24m / 5y)</td><td>45.6 / 67.7 / 76.9 / 97.3 cm</td><td>49.1 / 72.3 / 84.5 / 108.4 cm</td><td>52.7 / 77.1 / 92.4 / 119.5 cm</td></tr>
      </tbody>
    </table>`;
  return section;
}

function enhanceAnamnesisSections(form){
  if(!form) return;
  const sections = [...form.children].filter(el => el && el.classList && el.classList.contains("anam-section"));
  sections.forEach((section, index) => {
    if(index < 2){
      if(section.tagName === "DETAILS") section.open = true;
      return;
    }
    if(section.tagName === "DETAILS"){
      if(!section.classList.contains("anam-ob-section")) section.open = true;
      return;
    }
    const title = section.querySelector(":scope > h3");
    if(!title) return;
    const details = document.createElement("details");
    details.className = section.className;
    for(const [key, val] of Object.entries(section.dataset)) details.dataset[key] = val;
    details.id = section.id;
    details.open = true;
    const summary = document.createElement("summary");
    const strong = document.createElement("strong");
    strong.innerHTML = title.innerHTML;
    summary.appendChild(strong);
    details.appendChild(summary);
    [...section.childNodes].forEach(node => {
      if(node !== title) details.appendChild(node);
    });
    section.replaceWith(details);
  });
}

function renderPediatricsAnamnesisForm(){
  const form = document.getElementById("anamnesis-pediatrics-form");
  if(!form) return;
  form.innerHTML = "";
  form.appendChild(buildSharedIdentificationSection());
  form.appendChild(buildSharedChiefComplaintSection());
  form.insertAdjacentHTML("beforeend", `
    <div class="anam-section">
      <h3>3. History of Present Illness (SOCRATES)</h3>
      <div class="anam-grid">
        <input name="ped_hpi_site" placeholder="Site / System involved" />
        <input name="ped_hpi_onset" placeholder="Onset (When? Doing what?)" />
        <input name="ped_hpi_timing" placeholder="Timing (How often?)" />
        <input name="ped_hpi_exacerbating" placeholder="Exacerbating factors" />
        <input name="ped_hpi_relieving" placeholder="Relieving factors" />
        <input name="ped_hpi_radiation" placeholder="Radiation / Spread" />
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span>Character / Nature of symptom</span>
        <label><input type="checkbox" name="ped_hpi_mild" /> Mild</label>
        <label><input type="checkbox" name="ped_hpi_moderate" /> Moderate</label>
        <label><input type="checkbox" name="ped_hpi_severe" /> Severe</label>
        <label><input type="checkbox" name="ped_hpi_progressive" /> Progressive</label>
        <label><input type="checkbox" name="ped_hpi_episodic" /> Episodic</label>
        <label><input type="checkbox" name="ped_hpi_fluctuating" /> Fluctuating</label>
        <input name="ped_hpi_other_character" placeholder="Other" />
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span>Associated symptoms</span>
        <label><input type="checkbox" name="ped_assoc_fever" /> Fever</label>
        <label><input type="checkbox" name="ped_assoc_fatigue" /> Fatigue</label>
        <label><input type="checkbox" name="ped_assoc_irritability" /> Irritability</label>
        <label><input type="checkbox" name="ped_assoc_poor_feeding" /> Poor feeding</label>
        <label><input type="checkbox" name="ped_assoc_cough" /> Cough</label>
        <label><input type="checkbox" name="ped_assoc_gi" /> GI symptoms</label>
        <label><input type="checkbox" name="ped_assoc_rash" /> Rash</label>
        <label><input type="checkbox" name="ped_assoc_sleep" /> Sleep changes</label>
        <label><input type="checkbox" name="ped_assoc_behavior" /> Behavioral changes</label>
        <label><input type="checkbox" name="ped_assoc_school" /> School issues</label>
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span>Severity / impact on functioning</span>
        <label><input type="checkbox" name="ped_impact_minimal" /> Minimal</label>
        <label><input type="checkbox" name="ped_impact_moderate" /> Moderate</label>
        <label><input type="checkbox" name="ped_impact_significant" /> Significant</label>
        <label><input type="checkbox" name="ped_impact_sleep" /> Interferes with sleep</label>
        <label><input type="checkbox" name="ped_impact_feeding" /> Interferes with feeding</label>
        <label><input type="checkbox" name="ped_impact_school" /> Interferes with school / play</label>
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span>Severity</span>
        <input name="ped_hpi_severity" type="number" min="1" max="10" step="1" placeholder="1-10" />
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span>Progression since onset</span>
        <label><input type="checkbox" name="ped_prog_improving" /> Improving</label>
        <label><input type="checkbox" name="ped_prog_worsening" /> Worsening</label>
        <label><input type="checkbox" name="ped_prog_unchanged" /> Unchanged</label>
        <label><input type="checkbox" name="ped_prog_recurrent" /> Recurrent</label>
      </div>
      <textarea name="ped_hpi_notes" placeholder="Notes"></textarea>
    </div>
    <div class="anam-section">
      <h3>4. Review of Systems</h3>
      <div class="anam-row"><strong>General</strong><label><input type="checkbox" name="ped_ros_general_fever" /> Fever</label><label><input type="checkbox" name="ped_ros_general_weight_loss" /> Weight loss</label><label><input type="checkbox" name="ped_ros_general_poor_appetite" /> Poor appetite</label><label><input type="checkbox" name="ped_ros_general_fatigue" /> Fatigue</label><label><input type="checkbox" name="ped_ros_general_night_sweats" /> Night sweats</label></div>
      <textarea name="ped_ros_general_notes" placeholder="General notes"></textarea>
      <div class="anam-row"><strong>Head and Neck</strong><label><input type="checkbox" name="ped_ros_head_headache" /> Headache</label><label><input type="checkbox" name="ped_ros_head_vision" /> Vision issues</label><label><input type="checkbox" name="ped_ros_head_ear_pain" /> Ear pain</label><label><input type="checkbox" name="ped_ros_head_nosebleeds" /> Nosebleeds</label><label><input type="checkbox" name="ped_ros_head_throat" /> Sore throat</label></div>
      <textarea name="ped_ros_head_notes" placeholder="Head and Neck notes"></textarea>
      <div class="anam-row"><strong>Cardiac</strong><label><input type="checkbox" name="ped_ros_cardiac_murmur" /> Murmur</label><label><input type="checkbox" name="ped_ros_cardiac_cyanosis" /> Cyanosis</label><label><input type="checkbox" name="ped_ros_cardiac_exercise" /> Poor exercise tolerance</label></div>
      <textarea name="ped_ros_cardiac_notes" placeholder="Cardiac notes"></textarea>
      <div class="anam-row"><strong>Respiratory</strong><label><input type="checkbox" name="ped_ros_resp_cough" /> Cough</label><label><input type="checkbox" name="ped_ros_resp_wheezing" /> Wheezing</label><label><input type="checkbox" name="ped_ros_resp_dyspnea" /> Dyspnea</label></div>
      <textarea name="ped_ros_resp_notes" placeholder="Respiratory notes"></textarea>
      <div class="anam-row"><strong>Gastrointestinal</strong><label><input type="checkbox" name="ped_ros_gi_vomiting" /> Vomiting</label><label><input type="checkbox" name="ped_ros_gi_diarrhea" /> Diarrhea</label><label><input type="checkbox" name="ped_ros_gi_constipation" /> Constipation</label><label><input type="checkbox" name="ped_ros_gi_blood" /> Blood in stool</label></div>
      <textarea name="ped_ros_gi_notes" placeholder="Gastrointestinal notes"></textarea>
      <div class="anam-row"><strong>GU</strong><label><input type="checkbox" name="ped_ros_gu_dysuria" /> Dysuria</label><label><input type="checkbox" name="ped_ros_gu_frequency" /> Frequency</label><label><input type="checkbox" name="ped_ros_gu_bedwetting" /> Bedwetting</label></div>
      <textarea name="ped_ros_gu_notes" placeholder="GU notes"></textarea>
      <div class="anam-row"><strong>Skin</strong><label><input type="checkbox" name="ped_ros_skin_rashes" /> Rashes</label><label><input type="checkbox" name="ped_ros_skin_eczema" /> Eczema</label><label><input type="checkbox" name="ped_ros_skin_allergies" /> Allergies</label></div>
      <textarea name="ped_ros_skin_notes" placeholder="Skin notes"></textarea>
      <div class="anam-row"><strong>Neuro</strong><label><input type="checkbox" name="ped_ros_neuro_seizures" /> Seizures</label><label><input type="checkbox" name="ped_ros_neuro_dizziness" /> Dizziness</label><label><input type="checkbox" name="ped_ros_neuro_fainting" /> Fainting</label></div>
      <textarea name="ped_ros_neuro_notes" placeholder="Neuro notes"></textarea>
    </div>`);
  form.appendChild(buildYesNoNotesTable("5. Prenatal History", PEDIATRICS_PRENATAL_ROWS, "ped_prenatal", { headingKey: "ped_n_5_prenatal" }));
  if(form.lastElementChild){
    form.lastElementChild.insertAdjacentHTML("beforeend", `
      <div class="anam-capture-subsection">
        <h4>Pregnancy details</h4>
        <div class="anam-grid">
          <input name="ped_prenatal_maternal_age" placeholder="Maternal age during pregnancy" />
          <textarea name="ped_prenatal_screening_notes" placeholder="Antenatal screening / scans / fetal growth details"></textarea>
          <textarea name="ped_prenatal_exposure_notes" placeholder="Medication, alcohol, nicotine, drugs, occupational or toxic exposures"></textarea>
        </div>
      </div>`);
  }
  form.insertAdjacentHTML("beforeend", `
    <div class="anam-section">
      <h3 data-anam-key="ped_n_6_birth_neonatal">6. Birth & Neonatal History</h3>
      <div class="anam-grid">
        <input name="ped_birth_place" data-anam-key="ped_place_of_birth" placeholder="Place of birth" />
        <input name="ped_gestational_week" data-anam-key="ped_gestational_week_at_birth" placeholder="Gestational week at birth" />
        <input name="ped_labor_duration" data-anam-key="ped_duration_of_labor" placeholder="Duration of labor" />
        <input name="ped_birth_weight" data-anam-key="ped_birth_weight" placeholder="Birth weight" />
        <input name="ped_apgar_1" placeholder="Apgar 1 min" />
        <input name="ped_apgar_5" placeholder="Apgar 5 min" />
        <input name="ped_apgar_10" placeholder="Apgar 10 min" />
        <input name="ped_hospital_stay_longer" data-anam-key="ped_longer_hospital_stay_if_yes_how_long" placeholder="Longer hospital stay if yes, how long" />
      </div>
      <div class="anam-row"><span data-anam-key="ped_gestational_age">Gestational age</span><label data-anam-key="ped_preterm"><input type="radio" name="ped_gestational_age" value="preterm" /> Preterm</label><label data-anam-key="ped_term"><input type="radio" name="ped_gestational_age" value="term" /> Term</label><label data-anam-key="ped_post_term"><input type="radio" name="ped_gestational_age" value="postterm" /> Post-term</label></div>
      <div class="anam-row"><span data-anam-key="ped_labor_induced">Labor induced</span><label data-anam-key="ped_yes"><input type="radio" name="ped_labor_induced" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_labor_induced" value="no" /> No</label><input name="ped_labor_induced_reason" data-anam-key="ped_reason" placeholder="Reason" /></div>
      <div class="anam-row"><span data-anam-key="ped_assisted_delivery">Assisted delivery</span><label data-anam-key="ped_forceps"><input type="checkbox" name="ped_delivery_forceps" /> Forceps</label><label data-anam-key="ped_vacuum"><input type="checkbox" name="ped_delivery_vacuum" /> Vacuum</label><label data-anam-key="ped_caesarean"><input type="checkbox" name="ped_delivery_caesarean" /> Caesarean</label><input name="ped_delivery_reason" data-anam-key="ped_reason" placeholder="Reason" /></div>
      <div class="anam-row"><span data-anam-key="ped_resuscitation">Resuscitation</span><label data-anam-key="ped_yes"><input type="radio" name="ped_resuscitation" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_resuscitation" value="no" /> No</label><span data-anam-key="ped_nicu_admission">NICU admission</span><label data-anam-key="ped_yes"><input type="radio" name="ped_nicu" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_nicu" value="no" /> No</label></div>
      <div class="anam-row"><span data-anam-key="ped_neonatal_problems">Neonatal problems</span><label data-anam-key="ped_jaundice"><input type="checkbox" name="ped_neonatal_jaundice" /> Jaundice</label><label data-anam-key="ped_infection"><input type="checkbox" name="ped_neonatal_infection" /> Infection</label><label data-anam-key="ped_seizures"><input type="checkbox" name="ped_neonatal_seizures" /> Seizures</label><label data-anam-key="ped_respiratory_distress"><input type="checkbox" name="ped_neonatal_respiratory" /> Respiratory distress</label><input name="ped_neonatal_other" data-anam-key="anam_other" placeholder="Other" /></div>
      <div class="anam-row"><span data-anam-key="ped_feeding">Feeding</span><label data-anam-key="ped_breast"><input type="checkbox" name="ped_feed_breast" /> Breast</label><label data-anam-key="ped_formula"><input type="checkbox" name="ped_feed_formula" /> Formula</label><label data-anam-key="ped_mixed"><input type="checkbox" name="ped_feed_mixed" /> Mixed</label><input name="ped_feed_formula_name" data-anam-key="ped_formula_name" placeholder="Formula name" /></div>
    </div>
    <div class="anam-section">
      <h3 data-anam-key="ped_n_7_developmental">7. Developmental History</h3>
      <div class="anam-capture-subsection">
        <h4>Feeding, nutrition, growth & elimination</h4>
        <div class="anam-grid">
          <textarea name="ped_feed_current_pattern" placeholder="Current feeding pattern / breast / formula / solids / meals"></textarea>
          <textarea name="ped_feed_difficulties" placeholder="Feeding difficulties: latch, sucking, fatigue, choking, coughing or cyanosis"></textarea>
          <textarea name="ped_feed_reflux_vomiting" placeholder="Reflux / vomiting / relationship to feeds"></textarea>
          <textarea name="ped_diet_appetite" placeholder="Appetite, dietary variety, restrictions and fluid intake"></textarea>
          <textarea name="ped_growth_concern" placeholder="Growth concern / weight or height trend / centile crossing"></textarea>
          <textarea name="ped_elimination_urine" placeholder="Urine / wet nappies / frequency / enuresis"></textarea>
          <textarea name="ped_elimination_stool" placeholder="Stool frequency, consistency, blood / mucus, constipation"></textarea>
          <textarea name="ped_toileting" placeholder="Toileting / continence / stool withholding concerns"></textarea>
        </div>
      </div>
      <div class="anam-capture-subsection">
        <h4>Developmental surveillance</h4>
        <textarea name="ped_dev_caregiver_concern" placeholder="Caregiver concerns about development, behaviour or learning"></textarea>
        <div class="anam-row">
          <span>Loss of previously acquired skills</span>
          <label><input type="radio" name="ped_dev_regression" value="yes" /> Yes</label>
          <label><input type="radio" name="ped_dev_regression" value="no" /> No</label>
        </div>
        <textarea name="ped_dev_regression_notes" placeholder="If yes: which skills, age at loss and progression"></textarea>
        <div class="anam-grid">
          <textarea name="ped_dev_gross_motor" placeholder="Gross motor development"></textarea>
          <textarea name="ped_dev_fine_motor" placeholder="Fine motor development"></textarea>
          <textarea name="ped_dev_language" placeholder="Language / communication development"></textarea>
          <textarea name="ped_dev_social_adaptive" placeholder="Social / adaptive / self-care development"></textarea>
        </div>
      </div>
      <div class="anam-grid">
        <input name="ped_dev_head_control" data-anam-key="ped_head_control_age" placeholder="Head control age achieved" />
        <input name="ped_dev_first_words" data-anam-key="ped_first_words_age" placeholder="First words age achieved" />
        <input name="ped_dev_rolling" data-anam-key="ped_rolling_age" placeholder="Rolling age achieved" />
        <input name="ped_dev_sentences" data-anam-key="ped_sentences_age" placeholder="Sentences age achieved" />
        <input name="ped_dev_sitting" data-anam-key="ped_sitting_age" placeholder="Sitting age achieved" />
        <input name="ped_dev_walking" data-anam-key="ped_walking_age" placeholder="Walking age achieved" />
        <input name="ped_dev_standing" data-anam-key="ped_standing_age" placeholder="Standing age achieved" />
      </div>
      <div class="anam-row"><strong data-anam-key="ped_additional_development">Additional Development</strong></div>
      <div class="anam-grid">
        <div><strong data-anam-key="ped_learning_difficulties">Learning difficulties</strong><div class="anam-row"><label data-anam-key="ped_yes"><input type="radio" name="ped_dev_learning" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_dev_learning" value="no" /> No</label></div><input name="ped_dev_learning_notes" data-anam-key="anam_notes" placeholder="Notes" /></div>
        <div><strong data-anam-key="ped_attention_problems">Attention problems</strong><div class="anam-row"><label data-anam-key="ped_yes"><input type="radio" name="ped_dev_attention" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_dev_attention" value="no" /> No</label></div><input name="ped_dev_attention_notes" data-anam-key="anam_notes" placeholder="Notes" /></div>
        <div><strong data-anam-key="ped_hyperactivity">Hyperactivity</strong><div class="anam-row"><label data-anam-key="ped_yes"><input type="radio" name="ped_dev_hyperactivity" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_dev_hyperactivity" value="no" /> No</label></div><input name="ped_dev_hyperactivity_notes" data-anam-key="anam_notes" placeholder="Notes" /></div>
        <div><strong data-anam-key="ped_behavioral_problems">Behavioral problems</strong><div class="anam-row"><label data-anam-key="ped_yes"><input type="radio" name="ped_dev_behavioral" value="yes" /> Yes</label><label data-anam-key="ped_no"><input type="radio" name="ped_dev_behavioral" value="no" /> No</label></div><input name="ped_dev_behavioral_notes" data-anam-key="anam_notes" placeholder="Notes" /></div>
      </div>
    </div>`);
  form.appendChild(buildPediatricsImmunizationSection());
  form.appendChild(buildYesNoNotesTable("9. Past Medical History", PEDIATRICS_PMH_ROWS, "ped_pmh", { headingKey: "ped_n_9_pmh" }));
  form.insertAdjacentHTML("beforeend", `
    <div class="anam-section">
      <h3 data-anam-key="ped_operations_hospitalizations">Operations & Hospitalizations</h3>
      <div class="anam-repeater" data-repeater="ped_hospitalizations">
        <div class="anam-repeater-head"><span>Date</span><span>Procedure/Diagnosis</span><span>Outcome</span><span></span></div>
        <div class="anam-repeater-body" id="ped-hospitalizations-rows"></div>
        <button type="button" id="ped-hospitalizations-add" class="anam-add-row">+</button>
      </div>
      <div class="anam-row" style="margin-top:8px">
        <span data-anam-key="anam_planned_operation_now">Planned operation now</span>
        <label data-anam-key="anam_yes"><input type="radio" name="ped_planned_op" value="yes" /> Yes</label>
        <label data-anam-key="anam_no"><input type="radio" name="ped_planned_op" value="no" /> No</label>
      </div>
      <div id="ped-planned-op-wrap" class="hidden" style="margin-top:8px">
        <div class="anam-repeater" data-repeater="ped_planned_op">
          <div class="anam-repeater-head">
            <span>Date</span><span>Procedure/Diagnosis</span><span>Outcome</span><span></span>
          </div>
          <div class="anam-repeater-body" id="ped-planned-op-rows"></div>
          <button type="button" id="ped-planned-op-add" class="anam-add-row">+</button>
        </div>
      </div>
    </div>
    <div class="anam-section">
      <h3 data-anam-key="anam_n_6_allergies_transfusions">Allergies & Transfusions</h3>
      <textarea name="ped_allergies" data-anam-key="anam_allergy_reaction" placeholder="Allergy / Reaction (Medication, food, environmental(pollen,chemicals,etc.),Topical(Soap,cosmetics,etc.),Vaccines,Contrast agents)"></textarea>
      <div class="anam-row">
        <span data-anam-key="anam_blood_transfusion_in_past">Blood transfusion in past</span>
        <label data-anam-key="anam_no"><input type="radio" name="ped_blood_transfusion" value="no" /> No</label>
        <label data-anam-key="anam_yes"><input type="radio" name="ped_blood_transfusion" value="yes" /> Yes</label>
      </div>
      <div id="ped-blood-transfusion-details-wrap" class="hidden">
        <input name="ped_blood_transfusion_number" placeholder="Number" />
        <div class="anam-row">
          <span data-anam-key="anam_reaction">Reaction</span>
          <label data-anam-key="anam_no"><input type="radio" name="ped_blood_transfusion_reaction" value="no" /> No</label>
          <label data-anam-key="anam_yes"><input type="radio" name="ped_blood_transfusion_reaction" value="yes" /> Yes</label>
        </div>
        <div id="ped-blood-transfusion-reaction-notes-wrap" class="hidden">
          <input name="ped_blood_transfusion_reaction_desc" placeholder="Reaction details" />
        </div>
      </div>
    </div>
    <div class="anam-section">
      <h3 data-anam-key="anam_n_7_medication">Medication</h3>
      <div class="anam-repeater" data-repeater="ped_medication">
        <div class="anam-repeater-head">
          <span data-anam-key="anam_drug">Drug</span><span data-anam-key="anam_dose">Dose</span><span data-anam-key="anam_medication_frequency">Frequency</span><span data-anam-key="anam_indication">Indication</span><span></span><span></span>
        </div>
        <div class="anam-repeater-body" id="ped-medication-rows"></div>
        <button type="button" id="ped-medication-add" class="anam-add-row">+</button>
      </div>
      <div class="anam-row">
        <span class="anam-med-question" data-anam-key="anam_over_the_counter_medicine">Regular use of over the counter medicine</span>
        <label data-anam-key="anam_yes"><input type="radio" name="ped_med_otc" value="yes" /> Yes</label>
        <label data-anam-key="anam_no"><input type="radio" name="ped_med_otc" value="no" /> No</label>
      </div>
      <div id="ped-med-otc-details-wrap" class="hidden">
        <input name="ped_med_otc_details" data-anam-key="anam_notes" placeholder="Notes" />
      </div>
      <div class="anam-row">
        <span class="anam-med-question" data-anam-key="anam_supplements_vitamins_herbal_products">Regular use of supplements / vitamins / herbal products</span>
        <label data-anam-key="anam_yes"><input type="radio" name="ped_med_supplements" value="yes" /> Yes</label>
        <label data-anam-key="anam_no"><input type="radio" name="ped_med_supplements" value="no" /> No</label>
      </div>
      <div id="ped-med-supplements-details-wrap" class="hidden">
        <input name="ped_med_supplements_details" data-anam-key="anam_notes" placeholder="Notes" />
      </div>
      <div class="anam-row">
        <span class="anam-med-question" data-anam-key="anam_history_of_misuse_of_prescribed_drugs">History of misuse of prescribed drugs</span>
        <label data-anam-key="anam_yes"><input type="radio" name="ped_med_misuse" value="yes" /> Yes</label>
        <label data-anam-key="anam_no"><input type="radio" name="ped_med_misuse" value="no" /> No</label>
      </div>
      <div id="ped-med-misuse-notes-wrap" class="hidden">
        <input name="ped_med_misuse_notes" data-anam-key="anam_notes" placeholder="Notes" />
      </div>
    </div>`);
  form.appendChild(buildYesNoNotesTable("10. Family History", PEDIATRICS_FAMILY_ROWS, "ped_family", { headingKey: "ped_n_10_family" }));
  const pediatricSocialSection = buildYesNoNotesTable("11. Social & Environmental History", PEDIATRICS_SOCIAL_ROWS, "ped_social", { headingKey: "ped_n_11_social" });
  pediatricSocialSection.insertAdjacentHTML("beforeend", `
    <div class="anam-capture-subsection">
      <h4>Home, school, sleep & support</h4>
      <div class="anam-grid">
        <textarea name="ped_social_household" placeholder="Who lives with the child / custody / siblings / main caregivers"></textarea>
        <textarea name="ped_social_support" placeholder="Family support / caregiver strain / community or professional support"></textarea>
        <textarea name="ped_social_school" placeholder="School year, attendance, performance, learning support, friends and bullying"></textarea>
        <textarea name="ped_social_sleep" placeholder="Bedtime, sleep duration, waking, snoring / apnoea, daytime sleepiness"></textarea>
        <textarea name="ped_social_safety" placeholder="Home and transport safety / safeguarding concerns"></textarea>
      </div>
    </div>`);
  form.appendChild(pediatricSocialSection);
  const pediatricSubstanceSection = buildYesNoNotesTable("12. Abuses / Substance Use", PEDIATRICS_SUBSTANCE_ROWS, "ped_substance", { headingKey: "ped_n_12_substance", caption: "Relevant especially in older children / adolescents.", captionKey: "ped_relevant_older_children" });
  pediatricSubstanceSection.insertAdjacentHTML("beforeend", `
    <details class="anam-capture-subsection">
      <summary>Adolescent psychosocial history (HEADSSS, when age-appropriate)</summary>
      <p class="anam-capture-subsection-note">For sensitive topics, offer private time with the adolescent where appropriate and follow local safeguarding rules.</p>
      <div class="anam-grid">
        <textarea name="ped_headsss_home" placeholder="Home: relationships, living arrangements, safety"></textarea>
        <textarea name="ped_headsss_education" placeholder="Education: school, performance, attendance, bullying, future plans"></textarea>
        <textarea name="ped_headsss_activities" placeholder="Activities: friends, hobbies, exercise, online / social media"></textarea>
        <textarea name="ped_headsss_drugs" placeholder="Drugs: nicotine / vaping, alcohol, recreational substances"></textarea>
        <textarea name="ped_headsss_relationships" placeholder="Relationships / sexuality / contraception / STI concerns when relevant"></textarea>
        <textarea name="ped_headsss_mood" placeholder="Mood, anxiety, self-harm, suicidal thoughts"></textarea>
        <textarea name="ped_headsss_safety" placeholder="Safety: violence, abuse, exploitation, risky behaviour"></textarea>
      </div>
    </details>`);
  form.appendChild(pediatricSubstanceSection);
  form.insertAdjacentHTML("beforeend", `
    <div class="anam-section">
      <h3>13. Status Praesens Generalis (SPG)</h3>
      <div class="anam-row"><span>Consciousness</span><label><input type="checkbox" name="ped_spg_alert" /> Alert</label><label><input type="checkbox" name="ped_spg_responsive" /> Responsive</label><label><input type="checkbox" name="ped_spg_lethargic" /> Lethargic</label><label><input type="checkbox" name="ped_spg_nonresponsive" /> Non-responsive</label></div>
      <textarea name="ped_spg_consciousness_notes" placeholder="Consciousness notes"></textarea>
      <div class="anam-row"><span>Orientation</span><label><input type="checkbox" name="ped_spg_person" /> Person</label><label><input type="checkbox" name="ped_spg_place" /> Place</label><label><input type="checkbox" name="ped_spg_time" /> Time</label></div>
      <textarea name="ped_spg_appearance" placeholder="General appearance"></textarea>
      <div class="anam-row"><span>Hydration</span><label><input type="checkbox" name="ped_spg_hydration_normal" /> Normal</label><label><input type="checkbox" name="ped_spg_hydration_mild" /> Mild dehydration</label><label><input type="checkbox" name="ped_spg_hydration_moderate" /> Moderate</label><label><input type="checkbox" name="ped_spg_hydration_severe" /> Severe</label></div>
      <div class="anam-row"><span>Nutrition status</span><label><input type="checkbox" name="ped_spg_nutrition_normal" /> Normal</label><label><input type="checkbox" name="ped_spg_nutrition_under" /> Underweight</label><label><input type="checkbox" name="ped_spg_nutrition_over" /> Overweight</label><label><input type="checkbox" name="ped_spg_nutrition_obese" /> Obese</label></div>
      <div class="anam-row"><span>Habitus</span><label><input type="checkbox" name="ped_spg_habitus_asthenic" /> Asthenic</label><label><input type="checkbox" name="ped_spg_habitus_normo" /> Normosthenic</label><label><input type="checkbox" name="ped_spg_habitus_hyper" /> Hypersthenic</label></div>
      <div class="anam-row"><span>Gait / Mobility</span><label><input type="checkbox" name="ped_spg_gait_normal" /> Normal</label><label><input type="checkbox" name="ped_spg_gait_ataxic" /> Ataxic</label><label><input type="checkbox" name="ped_spg_gait_hemi" /> Hemiparetic</label><label><input type="checkbox" name="ped_spg_gait_shuffling" /> Shuffling</label><label><input type="checkbox" name="ped_spg_gait_aid" /> Uses aid</label></div>
      <textarea name="ped_spg_gait_notes" placeholder="Gait / mobility notes"></textarea>
      <div class="anam-row"><span>Speech</span><label><input type="checkbox" name="ped_spg_speech_normal" /> Normal</label><label><input type="checkbox" name="ped_spg_speech_dysarthria" /> Dysarthria</label><label><input type="checkbox" name="ped_spg_speech_aphasia" /> Aphasia</label><label><input type="checkbox" name="ped_spg_speech_slurred" /> Slurred</label></div>
      <div class="anam-row"><span>Position</span><label><input type="checkbox" name="ped_spg_position_active" /> Active</label><label><input type="checkbox" name="ped_spg_position_passive" /> Passive</label><label><input type="checkbox" name="ped_spg_position_forced" /> Forced</label></div>
      <textarea name="ped_spg_skin" placeholder="Skin color / rashes / lesions"></textarea>
      <div class="anam-row"><span>Odor</span><label><input type="checkbox" name="ped_spg_odor_alcohol" /> Alcohol</label><label><input type="checkbox" name="ped_spg_odor_ketosis" /> Ketosis</label><label><input type="checkbox" name="ped_spg_odor_uremic" /> Uremic</label><label><input type="checkbox" name="ped_spg_odor_hepatic" /> Hepatic</label><input name="ped_spg_odor_other" placeholder="Other" /></div>
    </div>
    <div class="anam-section">
      <h3>14. Vital Signs</h3>
      <div class="anam-grid">
        <input name="ped_vital_temp" placeholder="Temp (C)" />
        <input name="ped_vital_spo2" placeholder="SpO2 (%)" />
        <input name="ped_vital_hr" placeholder="HR (/min)" />
        <input name="ped_vital_weight" placeholder="Weight (kg)" />
        <input name="ped_vital_rr" placeholder="RR (/min)" />
        <input name="ped_vital_weight_percentile" placeholder="Weight percentile" />
        <input name="ped_vital_bp" placeholder="BP (mmHg)" />
        <input name="ped_vital_height" placeholder="Height (cm)" />
        <input name="ped_vital_height_percentile" placeholder="Height percentile" />
        <input name="ped_vital_head_circumference" placeholder="Head circumference (cm)" />
      </div>
      <div class="anam-row"><span>Taken</span><label><input type="checkbox" name="ped_vital_from_monitor" /> Directly from monitor</label><label><input type="checkbox" name="ped_vital_from_chart" /> From patient charts</label><input name="ped_vital_when" placeholder="If from charts, when" /></div>
      <textarea name="ped_vital_notes" placeholder="Vital signs notes"></textarea>
    </div>
    <div class="anam-section">
      <h3>15. Status Praesens Localis (SPL)</h3>
      <div class="anam-grid">
        <div><span>Peripheral IV line</span><div class="anam-row"><label><input type="radio" name="ped_spl_iv" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_iv" value="no" /> No</label></div><input name="ped_spl_iv_notes" placeholder="Notes" /></div>
        <div><span>Central venous catheter</span><div class="anam-row"><label><input type="radio" name="ped_spl_cvc" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_cvc" value="no" /> No</label></div><input name="ped_spl_cvc_notes" placeholder="Notes" /></div>
        <div><span>Foley catheter</span><div class="anam-row"><label><input type="radio" name="ped_spl_foley" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_foley" value="no" /> No</label></div><input name="ped_spl_foley_notes" placeholder="Notes" /></div>
        <div><span>Drains</span><div class="anam-row"><label><input type="radio" name="ped_spl_drains" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_drains" value="no" /> No</label></div><input name="ped_spl_drains_notes" placeholder="Notes" /></div>
        <div><span>Oxygen therapy</span><div class="anam-row"><label><input type="radio" name="ped_spl_o2" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_o2" value="no" /> No</label></div><input name="ped_spl_o2_notes" placeholder="Notes" /></div>
        <div><span>ECG monitoring</span><div class="anam-row"><label><input type="radio" name="ped_spl_ecg" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_ecg" value="no" /> No</label></div><input name="ped_spl_ecg_notes" placeholder="Notes" /></div>
        <div><span>Vital function monitor</span><div class="anam-row"><label><input type="radio" name="ped_spl_monitor" value="yes" /> Yes</label><label><input type="radio" name="ped_spl_monitor" value="no" /> No</label></div><input name="ped_spl_monitor_notes" placeholder="Notes" /></div>
      </div>
      <textarea name="ped_spl_head" placeholder="Head / face / scalp / hair notes"></textarea>
      <textarea name="ped_spl_cranial_nerves" placeholder="Cranial nerves notes"></textarea>
      <textarea name="ped_spl_eyes" placeholder="Eyes notes"></textarea>
      <textarea name="ped_spl_ears_nose" placeholder="Ears & nose notes"></textarea>
      <textarea name="ped_spl_mouth_pharynx" placeholder="Mouth & pharynx notes"></textarea>
      <textarea name="ped_spl_neck" placeholder="Neck notes"></textarea>
      <textarea name="ped_spl_thorax" placeholder="Thorax / lungs / heart notes"></textarea>
      <textarea name="ped_spl_abdomen" placeholder="Abdomen notes"></textarea>
      <div class="anam-row"><span>Special abdominal signs</span><label><input type="checkbox" name="ped_spl_blumberg_pos" /> Blumberg +</label><label><input type="checkbox" name="ped_spl_murphy_pos" /> Murphy +</label><label><input type="checkbox" name="ped_spl_mcburney_pos" /> McBurney / Rovsing +</label><label><input type="checkbox" name="ped_spl_tapotement_pos" /> Tapotement +</label></div>
      <textarea name="ped_spl_limbs" placeholder="Limbs / joints / pulses notes"></textarea>
      <textarea name="ped_spl_pulses_upper" placeholder="Upper limb pulses notes"></textarea>
      <textarea name="ped_spl_pulses_lower" placeholder="Lower limb pulses notes"></textarea>
      <input name="ped_spl_capillary_refill" placeholder="Capillary refill time (seconds)" />
      <div class="anam-row"><span>Spine posture & curvature</span><label><input type="checkbox" name="ped_spine_normal" /> Normal</label><label><input type="checkbox" name="ped_spine_scoliosis" /> Scoliosis</label><label><input type="checkbox" name="ped_spine_kyphosis" /> Kyphosis</label><label><input type="checkbox" name="ped_spine_lordosis" /> Lordosis</label></div>
      <textarea name="ped_spine_notes" placeholder="Spine notes"></textarea>
      <textarea name="ped_spine_mobility" placeholder="Spine mobility notes"></textarea>
    </div>`);
  form.appendChild(buildPediatricsReferenceSection());
}

function createPsychiatrySection(number, title, caption = ""){
  const section = document.createElement("div");
  section.className = "anam-section anam-psych-section";

  const heading = document.createElement("h3");
  heading.appendChild(document.createTextNode(`${number}. `));
  heading.appendChild(renderTermWithHelp(title));
  section.appendChild(heading);

  if(caption){
    const intro = document.createElement("p");
    intro.className = "anam-psych-section-intro";
    intro.textContent = caption;
    section.appendChild(intro);
  }
  return section;
}

function getPsychiatryFields(fields, sectionId, groupIds = null){
  const groupSet = Array.isArray(groupIds) ? new Set(groupIds) : null;
  return fields.filter(field => {
    if(String(field.section_id || "") !== sectionId) return false;
    if(groupSet && !groupSet.has(String(field.group_id || ""))) return false;
    const fieldId = String(field.field_id || "").trim();
    return fieldId && !SHARED_PSYCHIATRY_FIELD_IDS.has(fieldId);
  });
}

function groupPsychiatryFields(fields){
  const groups = [];
  let current = null;
  for(const field of fields){
    const id = String(field.group_id || "").trim() || "group";
    const name = String(field.group_name || "").trim() || "Details";
    if(!current || current.id !== id || current.name !== name){
      current = { id, name, fields: [] };
      groups.push(current);
    }
    current.fields.push(field);
  }
  return groups;
}

function appendPsychiatryGroup(parent, group, opts = {}){
  if(!group || !Array.isArray(group.fields) || group.fields.length === 0) return;
  const groupEl = document.createElement("div");
  groupEl.className = "anam-group anam-psych-group";
  if(opts.compact) groupEl.classList.add("anam-psych-group-compact");

  if(group.name){
    const title = document.createElement("strong");
    title.className = "anam-group-title";
    title.appendChild(renderTermWithHelp(group.name));
    groupEl.appendChild(title);
  }

  const checkboxFields = group.fields.filter(field => (normalizePsychiatryFieldType(field.field_type) || "text") === "checkbox");
  const otherFields = group.fields.filter(field => (normalizePsychiatryFieldType(field.field_type) || "text") !== "checkbox");

  if(checkboxFields.length > 0){
    const choices = document.createElement("div");
    choices.className = "anam-psych-choice-grid";
    for(const field of checkboxFields){
      choices.appendChild(buildPsychiatryCheckboxLabel(field, { clinician: isClinicianRole(field) }));
    }
    groupEl.appendChild(choices);
  }

  if(otherFields.length > 0){
    const grid = document.createElement("div");
    grid.className = "anam-grid anam-psych-field-grid";
    for(const field of otherFields){
      grid.appendChild(buildPsychiatryAnamnesisField(field, { compact: !!opts.compact }));
    }
    groupEl.appendChild(grid);
  }

  parent.appendChild(groupEl);
}

function appendPsychiatryFieldGroups(parent, fields, opts = {}){
  for(const group of groupPsychiatryFields(fields)){
    appendPsychiatryGroup(parent, group, opts);
  }
}

function appendPsychiatryFlatFields(parent, fields, opts = {}){
  if(!Array.isArray(fields) || fields.length === 0) return;
  const grid = document.createElement("div");
  grid.className = "anam-grid anam-psych-field-grid anam-psych-flat-grid";
  for(const field of fields){
    grid.appendChild(buildPsychiatryAnamnesisField(field, { compact: !!opts.compact }));
  }
  parent.appendChild(grid);
}

function appendPsychiatryPromptGuide(parent, promptFields, title = "Interview prompts"){
  if(!Array.isArray(promptFields) || promptFields.length === 0) return;
  const details = document.createElement("details");
  details.className = "anam-psych-prompts anam-psych-guidance";

  const summary = document.createElement("summary");
  const summaryTitle = document.createElement("span");
  summaryTitle.className = "anam-psych-prompt-summary-title";
  const icon = document.createElement("span");
  icon.className = "anam-psych-prompt-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.textContent = "↳";
  const titleText = document.createElement("strong");
  titleText.textContent = title;
  summaryTitle.append(icon, titleText);
  const count = document.createElement("span");
  count.className = "anam-psych-summary-count";
  count.textContent = `${promptFields.length} ${promptFields.length === 1 ? "question" : "questions"}`;
  summary.append(summaryTitle, count);
  details.appendChild(summary);

  const note = document.createElement("p");
  note.className = "anam-psych-details-note";
  note.textContent = "Suggested wording only. Ask what is relevant, then document the patient's answer in the clinical field above.";
  details.appendChild(note);

  const list = document.createElement("ul");
  list.className = "anam-psych-prompt-list";
  for(const field of promptFields){
    const question = String(field && field.field_label || "").trim();
    if(!question) continue;
    const item = document.createElement("li");
    item.className = "anam-psych-prompt-line";
    item.textContent = question;
    list.appendChild(item);
  }
  details.appendChild(list);
  parent.appendChild(details);
}

function appendPsychiatryStudentSummaryBlock(parent, opts = {}){
  const wrap = document.createElement("div");
  wrap.className = "anam-psych-student-block";

  const label = document.createElement("div");
  label.className = "anam-psych-field-label anam-psych-student-block-title";
  label.appendChild(renderTermWithHelp(opts.label || "Clinical findings", { description: opts.description || "" }));
  wrap.appendChild(label);

  const textarea = document.createElement("textarea");
  textarea.name = opts.name || "";
  textarea.placeholder = opts.placeholder || "Document relevant positives, negatives and the patient's description.";
  textarea.className = "anam-psych-student-summary";
  wrap.appendChild(textarea);

  appendPsychiatryPromptGuide(wrap, opts.prompts || [], opts.promptTitle || "Interview prompts");
  parent.appendChild(wrap);
  return wrap;
}

function appendPsychiatryAdvancedDetails(parent, advancedFields){
  if(!Array.isArray(advancedFields) || advancedFields.length === 0) return;
  const details = document.createElement("details");
  details.className = "anam-psych-advanced";

  const summary = document.createElement("summary");
  const title = document.createElement("strong");
  title.textContent = "Advanced psychopathology terminology";
  const count = document.createElement("span");
  count.className = "anam-psych-summary-count";
  count.textContent = `${advancedFields.length} terms`;
  summary.append(title, count);
  details.appendChild(summary);

  const note = document.createElement("p");
  note.className = "anam-psych-details-note";
  note.textContent = "Optional clinician-level descriptors. Complex terms retain the ? explanations and are kept outside the routine interview flow.";
  details.appendChild(note);

  const bySection = [];
  let currentSection = null;
  for(const field of advancedFields){
    const sectionId = String(field.section_id || "");
    const sectionName = String(field.section_name || sectionId || "Psychopathology");
    if(!currentSection || currentSection.id !== sectionId || currentSection.name !== sectionName){
      currentSection = { id: sectionId, name: sectionName, fields: [] };
      bySection.push(currentSection);
    }
    currentSection.fields.push(field);
  }

  for(const section of bySection){
    const block = document.createElement("div");
    block.className = "anam-psych-advanced-block";
    const heading = document.createElement("h4");
    heading.appendChild(renderTermWithHelp(section.name));
    block.appendChild(heading);
    appendPsychiatryFieldGroups(block, section.fields, { compact: true });
    details.appendChild(block);
  }

  parent.appendChild(details);
}

function appendPsychiatrySyndromeDetails(parent, syndromeFields){
  if(!Array.isArray(syndromeFields) || syndromeFields.length === 0) return;
  const details = document.createElement("details");
  details.className = "anam-psych-advanced anam-psych-syndromes";
  const summary = document.createElement("summary");
  const title = document.createElement("strong");
  title.textContent = "Syndromological classification (optional)";
  const count = document.createElement("span");
  count.className = "anam-psych-summary-count";
  count.textContent = `${syndromeFields.length} items`;
  summary.append(title, count);
  details.appendChild(summary);
  const note = document.createElement("p");
  note.className = "anam-psych-details-note";
  note.textContent = "Keep this for teaching and formal psychiatric description; it is no longer part of the routine history-taking path.";
  details.appendChild(note);
  appendPsychiatryFieldGroups(details, syndromeFields, { compact: true });
  parent.appendChild(details);
}

function renderPsychiatryAnamnesisForm(fields){
  const form = document.getElementById("anamnesis-psychiatry-form");
  if(!form) return;
  form.innerHTML = "";
  form.classList.add("anam-psych-form-v2");
  if(!Array.isArray(fields) || fields.length === 0){
    const empty = document.createElement("p");
    empty.className = "muted";
    empty.textContent = "Psychiatry anamnesis data not found.";
    form.appendChild(empty);
    return;
  }

  // Keep the first two sections identical to the other anamnesis workflows so
  // they can be transferred safely when the user switches form type.
  form.appendChild(buildSharedIdentificationSection());
  form.appendChild(buildSharedChiefComplaintSection());

  const coreScreenGroups = {
    psych_03: new Set(["core_questions", "manic_questions", "anxiety_questions"]),
    psych_04: new Set(["formal_questions", "content_questions", "ocd_questions"]),
    psych_05: new Set(["questions"]),
    psych_06: new Set(["questions"]),
    psych_08: new Set(["questions"])
  };

  const advancedFields = fields.filter(field => {
    const sectionId = String(field.section_id || "");
    const groupId = String(field.group_id || "");
    if(sectionId === "psych_07") return true;
    if(sectionId === "psych_09" && groupId === "personality_list") return true;
    const coreGroups = coreScreenGroups[sectionId];
    if(!coreGroups) return false;
    return !coreGroups.has(groupId);
  });

  // 3. History of present illness
  const hpi = createPsychiatrySection(
    3,
    "History of Present Illness",
    "Build the chronology in the patient's own words: onset, course, context, modifiers, functional impact and previous similar episodes."
  );
  appendPsychiatryFieldGroups(hpi, getPsychiatryFields(fields, "psych_02"));
  appendPsychiatryPromptGuide(
    hpi,
    getPsychiatryFields(fields, "psych_21", ["open_hpi", "open_probe"]),
    "History-taking prompts"
  );
  form.appendChild(hpi);

  // 4. Current psychiatric symptoms. The student's documentation stays compact;
  // question banks are teaching aids only and therefore never become patient data.
  const currentSymptoms = createPsychiatrySection(
    4,
    "Current Psychiatric Symptoms",
    "Document the important findings in your own words. Open the suggested questions only when you need help exploring a symptom domain."
  );
  const symptomScreen = document.createElement("div");
  symptomScreen.className = "anam-psych-screening anam-psych-student-screening";
  const screenTitle = document.createElement("h4");
  screenTitle.textContent = "Focused symptom documentation";
  symptomScreen.appendChild(screenTitle);

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_mood_biological",
    label: "Mood & biological symptoms",
    placeholder: "Mood, enjoyment, sleep, appetite, energy, psychomotor change and functional impact...",
    promptTitle: "Mood & biological interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_03", ["core_questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_mood", "open_biological"])
    ]
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_anxiety",
    label: "Anxiety symptoms",
    placeholder: "Worry, panic, phobic avoidance, tension, compulsive behaviour and relevant triggers...",
    promptTitle: "Anxiety interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_03", ["anxiety_questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_anxiety"])
    ]
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_trauma_dissociation",
    label: "Trauma-related & dissociative symptoms",
    placeholder: "Trauma exposure, intrusive memories, nightmares, flashbacks, avoidance, hyperarousal, detachment or dissociation...",
    promptTitle: "Trauma / PTSD interview prompts",
    prompts: getPsychiatryFields(fields, "psych_21", ["open_trauma"])
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_eating",
    label: "Eating, weight & body-image symptoms",
    placeholder: "Restriction, binge eating, compensatory behaviour, weight change, body image and physical consequences...",
    promptTitle: "Eating-disorder interview prompts",
    prompts: getPsychiatryFields(fields, "psych_21", ["open_eating"])
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_activation",
    label: "Elevated / irritable mood & activation",
    placeholder: "Periods of elevated or irritable mood, reduced need for sleep, increased activity, confidence or risky behaviour...",
    promptTitle: "Elevated mood interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_03", ["manic_questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_mania"])
    ]
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_thought",
    label: "Thought form & content",
    description: "Thought form describes how ideas are organised and connected; thought content describes what the patient is thinking about, such as delusions, obsessions or preoccupations.",
    placeholder: "Organisation and flow of thought, unusual beliefs, obsessions, preoccupations or thought interference...",
    promptTitle: "Thought interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_04", ["formal_questions", "content_questions", "ocd_questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_thought_process"])
    ]
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_perception_psychosis",
    label: "Perception & psychotic symptoms",
    description: "Perceptual symptoms include hallucinations and illusions. Psychotic symptoms may also include fixed false beliefs or experiences of external influence.",
    placeholder: "Hallucinations, illusions, suspiciousness, unusual beliefs, experiences of control or other psychotic symptoms...",
    promptTitle: "Perception & psychosis interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_05", ["questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_psychosis"])
    ]
  });

  appendPsychiatryStudentSummaryBlock(symptomScreen, {
    name: "psych_symptoms_cognition_behaviour",
    label: "Cognition, motivation & behaviour",
    placeholder: "Attention, memory, orientation, motivation, activity, withdrawal, impulsivity or behavioural change...",
    promptTitle: "Cognition & behaviour interview prompts",
    prompts: [
      ...getPsychiatryFields(fields, "psych_06", ["questions"]),
      ...getPsychiatryFields(fields, "psych_08", ["questions"]),
      ...getPsychiatryFields(fields, "psych_21", ["open_cognition", "open_motivation"])
    ]
  });

  currentSymptoms.appendChild(symptomScreen);
  appendPsychiatryAdvancedDetails(currentSymptoms, advancedFields);
  form.appendChild(currentSymptoms);

  // 5. Past psychiatric history
  const pastPsych = createPsychiatrySection(
    5,
    "Past Psychiatric History",
    "Previous episodes, admissions, treatment response, adherence, self-harm and relevant legal history."
  );
  appendPsychiatryFieldGroups(pastPsych, getPsychiatryFields(fields, "psych_11"));
  appendPsychiatryPromptGuide(pastPsych, getPsychiatryFields(fields, "psych_21", ["open_pph"]));
  form.appendChild(pastPsych);

  // 6. Medical history, medication and allergies
  const medical = createPsychiatrySection(
    6,
    "Medical History, Medication & Allergies",
    "Record organic contributors and treatments that may explain, worsen or mimic psychiatric symptoms."
  );
  appendPsychiatryFlatFields(medical, getPsychiatryFields(fields, "psych_12"), { compact: true });
  appendPsychiatryPromptGuide(medical, getPsychiatryFields(fields, "psych_21", ["open_medical"]));
  form.appendChild(medical);

  // 7. Substance use
  const substance = createPsychiatrySection(
    7,
    "Substance Use",
    "Document substance, pattern, amount, timing, intoxication or withdrawal, and relationship to symptoms."
  );
  appendPsychiatryFlatFields(substance, getPsychiatryFields(fields, "psych_13"), { compact: true });
  appendPsychiatryPromptGuide(substance, getPsychiatryFields(fields, "psych_21", ["open_substance"]));
  form.appendChild(substance);

  // 8. Family history
  const family = createPsychiatrySection(
    8,
    "Family History",
    "Psychiatric illness, suicide or self-harm, substance use, neurodevelopmental conditions and relevant family dynamics."
  );
  appendPsychiatryFlatFields(family, getPsychiatryFields(fields, "psych_14"), { compact: true });
  appendPsychiatryPromptGuide(family, getPsychiatryFields(fields, "psych_21", ["open_family"]));
  form.appendChild(family);

  // 9. Personal, premorbid and social history
  const personal = createPsychiatrySection(
    9,
    "Personal, Premorbid & Social History",
    "Baseline personality and functioning, living situation, work or education, relationships, trauma, supports and legal context."
  );
  const basicPersonal = getPsychiatryFields(fields, "psych_01");
  appendPsychiatryFlatFields(personal, basicPersonal, { compact: true });
  appendPsychiatryFieldGroups(personal, getPsychiatryFields(fields, "psych_09", ["premorbid"]));
  appendPsychiatryFlatFields(personal, getPsychiatryFields(fields, "psych_15"), { compact: true });
  appendPsychiatryPromptGuide(personal, getPsychiatryFields(fields, "psych_21", ["open_social", "open_developmental"]));
  form.appendChild(personal);

  // 10. Risk assessment
  const risk = createPsychiatrySection(
    10,
    "Risk Assessment",
    "Current and recent risk to self or others, self-neglect, vulnerability, access to means and immediate safety concerns."
  );
  appendPsychiatryFieldGroups(risk, getPsychiatryFields(fields, "psych_10"));
  appendPsychiatryPromptGuide(risk, getPsychiatryFields(fields, "psych_21", ["open_risk", "open_risk_aggression"]));
  form.appendChild(risk);

  // 11. MSE
  const mse = createPsychiatrySection(
    11,
    "Status Praesens Psychicus (Mental State Examination)",
    "A concise objective snapshot of the patient's mental state during the interview."
  );
  appendPsychiatryFlatFields(mse, getPsychiatryFields(fields, "psych_16"), { compact: true });
  appendPsychiatryPromptGuide(mse, getPsychiatryFields(fields, "psych_21", ["open_insight"]), "Insight interview prompts");
  form.appendChild(mse);

  // 12. Physical / neurological screen
  const physical = createPsychiatrySection(
    12,
    "Physical & Neurological Screening",
    "Brief somatic screening for organic causes, intoxication or withdrawal, medication effects and urgent medical problems."
  );
  appendPsychiatryFlatFields(physical, getPsychiatryFields(fields, "psych_17"), { compact: true });
  form.appendChild(physical);

  // 13. Clinical formulation
  const formulation = createPsychiatrySection(
    13,
    "Clinical Formulation",
    "Summarize the working diagnosis and a focused differential after the history and examination are complete."
  );
  appendPsychiatryFlatFields(formulation, getPsychiatryFields(fields, "psych_18"));
  appendPsychiatryFlatFields(formulation, getPsychiatryFields(fields, "psych_20"), { compact: true });
  appendPsychiatrySyndromeDetails(formulation, getPsychiatryFields(fields, "psych_19"));
  form.appendChild(formulation);

  refreshAnamnesisInputMode();
}

async function ensurePsychiatryAnamnesisFormBuilt(){
  const form = document.getElementById("anamnesis-psychiatry-form");
  if(!form) return;
  if(form.dataset.ready === "1") return;
  try{
    const [fields] = await Promise.all([
      loadPsychiatryAnamnesisRows(),
      loadPsychiatryTermExplanations()
    ]);
    renderPsychiatryAnamnesisForm(fields);
    installAnamnesisWorkflowParity(form, "psychiatry");
    refreshAnamnesisInputMode();
    form.dataset.ready = "1";
    form.addEventListener("input", (event)=>{
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetName = target && "name" in target ? String(target.name || "") : "";
      if(targetName === "ident_dob"){
        syncAgeFromDob(form);
      }
      scheduleAnamnesisSave();
    });
    form.addEventListener("change", (event)=>{
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetName = target && "name" in target ? String(target.name || "") : "";
      if(targetName === "ident_dob"){
        syncAgeFromDob(form);
      }
      scheduleAnamnesisSave();
    });
  }catch(e){
    form.innerHTML = "";
    const msg = document.createElement("p");
    msg.className = "muted";
    msg.textContent = "Failed to load psychiatry anamnesis form.";
    form.appendChild(msg);
    console.warn("Psychiatry anamnesis form load failed:", e.message || e);
  }
}

function ensurePediatricsAnamnesisFormBuilt(){
  const form = document.getElementById("anamnesis-pediatrics-form");
  if(!form) return;
  if(form.dataset.ready === "1") return;
  renderPediatricsAnamnesisForm();
  installAnamnesisWorkflowParity(form, "pediatrics");
  bindAllAnamnesisRepeaterButtons();
  applyAnamnesisTranslationsToDom();
  refreshAnamnesisInputMode();
  form.dataset.ready = "1";
  form.addEventListener("input", (event)=>{
    const target = event.target instanceof HTMLElement ? event.target : null;
    const targetName = target && "name" in target ? String(target.name || "") : "";
    if(targetName === "ident_dob"){
      syncAgeFromDob(form);
    }
    scheduleAnamnesisSave();
  });
  form.addEventListener("change", (event)=>{
    const target = event.target instanceof HTMLElement ? event.target : null;
    const targetName = target && "name" in target ? String(target.name || "") : "";
    if(targetName === "ident_dob"){
      syncAgeFromDob(form);
    }
    if(targetName === "ped_med_otc" || targetName === "ped_med_supplements"){
      updatePediatricsMedicationDetailsVisibility();
    }
    if(targetName === "ped_med_misuse"){
      updatePediatricsMedicationConditionalVisibility();
    }
    if(targetName === "ped_planned_op"){
      updatePediatricsPlannedOperationVisibility();
    }
    if(targetName === "ped_blood_transfusion" || targetName === "ped_blood_transfusion_reaction"){
      updatePediatricsBloodTransfusionVisibility();
    }
    scheduleAnamnesisSave();
  });
}

function collectAnamnesisData(form){
  const data = {};
  form.querySelectorAll("input, textarea, select").forEach(el=>{
    if(!el.name) return;
    if(el.type === "checkbox") data[el.name] = el.checked;
    else if(el.type === "radio"){
      if(el.checked) data[el.name] = el.value;
    } else {
      data[el.name] = el.value;
    }
  });
  return data;
}

function applyAnamnesisData(form, data){
  form.querySelectorAll("input, textarea, select").forEach(el=>{
    if(!el.name || !(el.name in data)) return;
    if(el.type === "checkbox") el.checked = !!data[el.name];
    else if(el.type === "radio") el.checked = (data[el.name] === el.value);
    else el.value = data[el.name];
  });
}

function normalizeAnamnesisReportText(value){
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function getAnamnesisReportTextWithoutControls(node){
  if(!node) return "";
  const clone = node.cloneNode(true);
  clone.querySelectorAll("input, textarea, select, button, .help-icon").forEach(el => el.remove());
  return normalizeAnamnesisReportText(clone.textContent || "");
}

function humanizeAnamnesisFieldName(name){
  return String(name || "")
    .replace(/^(?:ped_|psych_)/, "")
    .replace(/_/g, " ")
    .replace(/\b\w/g, char => char.toUpperCase())
    .trim();
}

function getAnamnesisReportTableLabel(control){
  const cell = control && control.closest ? control.closest("td") : null;
  const row = cell ? cell.closest("tr") : null;
  const table = row ? row.closest("table") : null;
  if(!cell || !row || !table) return "";
  const cells = [...row.children];
  const columnIndex = cells.indexOf(cell);
  const rowLabel = cells.length > 0 && cells[0] !== cell ? getAnamnesisReportTextWithoutControls(cells[0]) : "";
  const headerCells = [...table.querySelectorAll("thead tr:last-child th")];
  const columnLabel = columnIndex >= 0 && headerCells[columnIndex]
    ? getAnamnesisReportTextWithoutControls(headerCells[columnIndex])
    : "";
  if(rowLabel && columnLabel && !/^(yes|no)$/i.test(columnLabel)) return `${rowLabel} — ${columnLabel}`;
  return rowLabel || columnLabel;
}

function getAnamnesisReportOptionLabel(control){
  const label = control && control.closest ? control.closest("label") : null;
  const text = getAnamnesisReportTextWithoutControls(label);
  return text || normalizeAnamnesisReportText(control && control.value);
}

function getAnamnesisReportContextLabel(control){
  if(!control) return "";
  const obField = control.closest(".anam-ob-field");
  if(obField){
    const label = getAnamnesisReportTextWithoutControls(obField.querySelector(":scope > .anam-ob-label, :scope > strong, :scope > span"));
    const repeat = control.closest(".anam-ob-repeat-row");
    const rowTitle = repeat ? getAnamnesisReportTextWithoutControls(repeat.querySelector(".anam-ob-repeat-heading > strong")) : "";
    return rowTitle ? `${rowTitle} — ${label}` : label;
  }
  const tableLabel = getAnamnesisReportTableLabel(control);
  if(tableLabel) return tableLabel;

  const psychField = control.closest(".anam-psych-field");
  if(psychField){
    const label = psychField.querySelector(":scope > .anam-psych-field-label");
    const text = getAnamnesisReportTextWithoutControls(label);
    if(text) return text;
  }

  const row = control.closest(".anam-row");
  if(row){
    const directHeading = [...row.children].find(el => el.matches && el.matches("span, strong, b"));
    const text = getAnamnesisReportTextWithoutControls(directHeading);
    if(text) return text;
  }

  const parent = control.parentElement;
  if(parent && !parent.matches("label")){
    const directHeading = [...parent.children].find(el => el !== control && el.matches && el.matches("strong, b, span"));
    const text = getAnamnesisReportTextWithoutControls(directHeading);
    if(text){
      const placeholder = normalizeAnamnesisReportText(control.getAttribute && control.getAttribute("placeholder"));
      if(placeholder && /notes?|details?|other/i.test(placeholder) && !text.toLowerCase().includes(placeholder.toLowerCase())){
        return `${text} — ${placeholder}`;
      }
      return text;
    }
  }

  const placeholder = normalizeAnamnesisReportText(control.getAttribute && control.getAttribute("placeholder"));
  if(placeholder && !/^(enter value|add notes|optional response notes)$/i.test(placeholder)) return placeholder;
  return humanizeAnamnesisFieldName(control.name);
}

function getAnamnesisReportControlValue(control){
  if(!control) return "";
  if(control.tagName === "SELECT"){
    if(!String(control.value || "").trim()) return "";
    const option = control.options && control.selectedIndex >= 0 ? control.options[control.selectedIndex] : null;
    return normalizeAnamnesisReportText(option ? option.textContent : control.value);
  }
  return normalizeAnamnesisReportText(control.value);
}

function isAnamnesisReportControlEligible(control){
  if(!control || !control.name || control.disabled || (control.readOnly && !control.dataset.anamDerived && control.name !== "vital_bmi" && !control.closest("#anamnesis-obstetric-form")) || control.type === "hidden") return false;
  if(control.closest(".hidden, [hidden]")) return false;
  if(control.closest(".anam-psych-prompts")) return false;
  return true;
}

function getAnamnesisReportSectionTitle(section){
  if(!section) return "";
  const title = section.querySelector(":scope > summary strong, :scope > summary, :scope > h3");
  const text = getAnamnesisReportTextWithoutControls(title);
  return text.replace(/^\s*\d+\s*[.)-]?\s*/, "").trim();
}

function collectAnamnesisReportSectionEntries(section){
  if(!section) return [];
  const controls = [...section.querySelectorAll("input[name], textarea[name], select[name]")].filter(isAnamnesisReportControlEligible);
  const entries = [];
  const processedRadios = new Set();
  const groupedCheckboxes = new Map();

  for(const control of controls){
    if(control.type === "radio"){
      if(processedRadios.has(control.name)) continue;
      processedRadios.add(control.name);
      const selected = controls.find(item => item.type === "radio" && item.name === control.name && item.checked);
      if(!selected) continue;
      const label = getAnamnesisReportContextLabel(selected) || humanizeAnamnesisFieldName(selected.name);
      const option = getAnamnesisReportOptionLabel(selected);
      entries.push({ label, value: option });
      continue;
    }

    if(control.type === "checkbox"){
      if(!control.checked) continue;
      const option = getAnamnesisReportOptionLabel(control) || humanizeAnamnesisFieldName(control.name);
      const row = control.closest(".anam-row");
      const rowHeading = row
        ? getAnamnesisReportTextWithoutControls([...row.children].find(el => el.matches && el.matches("span, strong, b")))
        : "";
      if(rowHeading){
        const key = rowHeading.toLocaleLowerCase();
        if(!groupedCheckboxes.has(key)) groupedCheckboxes.set(key, { label: rowHeading, values: [] });
        groupedCheckboxes.get(key).values.push(option);
      } else {
        entries.push({ label: option, value: "" });
      }
      continue;
    }

    const value = getAnamnesisReportControlValue(control);
    if(!value) continue;
    const label = getAnamnesisReportContextLabel(control) || humanizeAnamnesisFieldName(control.name);
    entries.push({ label, value });
  }

  for(const group of groupedCheckboxes.values()){
    if(group.values.length) entries.push({ label: group.label, value: group.values.join(", ") });
  }
  return entries;
}

function getAnamnesisReportFormValue(form, name){
  if(!form || !name) return "";
  const controls = [...form.querySelectorAll(`[name="${name}"]`)];
  if(controls.length === 0) return "";
  const first = controls[0];
  if(first.type === "radio"){
    const selected = controls.find(control => control.checked);
    return selected ? getAnamnesisReportOptionLabel(selected) : "";
  }
  if(first.type === "checkbox") return first.checked ? getAnamnesisReportOptionLabel(first) : "";
  return getAnamnesisReportControlValue(first);
}

function buildStructuredAnamnesisReport(){
  const record = getActiveAnamnesisPatientRecord();
  const form = getActiveAnamnesisForm();
  if(!record || !form) return "";

  const type = normalizeAnamnesisType(record.anamnesisType);
  const typeLabel = getAnamnesisTypeLabel(type);
  const title = tOr("anamnesis_structured_report", "Structured report");
  const patientLabel = tOr("anamnesis_report_patient", "Patient");
  const workflowLabel = tOr("anamnesis_report_workflow", "Workflow");
  const admittedLabel = tOr("anamnesis_report_admitted", "Admitted");
  const chiefLabel = tOr("anamnesis_report_chief_complaint", "Chief complaint");
  const notesLabel = tOr("anamnesis_report_general_notes", "General notes");

  const name = getAnamnesisReportFormValue(form, "ident_full_name") || normalizeAnamnesisReportText(record.name) || tOr("anamnesis_unnamed_patient", "Unnamed patient");
  const age = getAnamnesisReportFormValue(form, "ident_age");
  const sex = getAnamnesisReportFormValue(form, "ident_sex");
  const dob = getAnamnesisReportFormValue(form, "ident_dob");
  const city = getAnamnesisReportFormValue(form, "ident_city");
  const admitted = getAnamnesisReportFormValue(form, "ident_admitted");
  const complaint = getAnamnesisReportFormValue(form, "chief_complaint") || normalizeAnamnesisReportText(record.chiefComplaint);

  const patientBits = [name];
  if(age) patientBits.push(`${age} y`);
  if(sex) patientBits.push(sex);
  if(dob) patientBits.push(`DOB ${dob}`);
  if(city) patientBits.push(city);

  const lines = [
    `${typeLabel} — ${title}`,
    `${patientLabel}: ${patientBits.join(" | ")}`,
    `${workflowLabel}: ${typeLabel}`
  ];
  if(admitted) lines.push(`${admittedLabel}: ${admitted}`);
  if(complaint) lines.push(`${chiefLabel}: ${complaint}`);
  if(type === "obstetric") {
    lines.push(`${document.documentElement.lang === "sk" ? "Stav pacientky" : "Patient status"}: ${getAnamnesisReportFormValue(form, "ob_pathway")}`);
    lines.push(document.documentElement.lang === "sk" ? "Prázdne odpovede nie sú negatívne nálezy. Vyšetrenia a diagnózy sú zahrnuté len podľa dokumentácie." : "Unanswered questions are not negative findings. Examinations and diagnoses are included only as documented.");
  }

  const sections = [...form.children].filter(el => el && el.classList && el.classList.contains("anam-section") && isAnamnesisSectionVisible(el));
  sections.slice(2).forEach(section => {
    const entries = collectAnamnesisReportSectionEntries(section);
    if(entries.length === 0) return;
    const sectionTitle = getAnamnesisReportSectionTitle(section) || tOr("anamnesis_report_section", "Section");
    lines.push("", sectionTitle.toUpperCase());
    entries.forEach(entry => {
      lines.push(entry.value ? `• ${entry.label}: ${entry.value}` : `• ${entry.label}`);
    });
  });

  const notes = normalizeAnamnesisReportText(document.getElementById("anamnesis-notes-text")?.value || record.notes);
  if(notes){
    lines.push("", notesLabel.toUpperCase(), `• ${notes}`);
  }

  if(lines.length <= 3 && !complaint){
    lines.push("", tOr("anamnesis_report_no_data", "No clinical information has been documented yet."));
  }
  return lines.join("\n").trim();
}

function setAnamnesisReportModalOpen(open){
  const modal = document.getElementById("anamnesis-report-modal");
  if(!modal) return;
  const willOpen = !!open;
  modal.classList.toggle("hidden", !willOpen);
  modal.setAttribute("aria-hidden", willOpen ? "false" : "true");
  if(willOpen){
    const output = document.getElementById("anamnesis-report-output");
    if(output){
      output.value = buildStructuredAnamnesisReport();
      output.scrollTop = 0;
    }
    const copyStatus = document.getElementById("anamnesis-report-copy-status");
    if(copyStatus) copyStatus.textContent = "";
  }
}

function openStructuredAnamnesisReport(){
  const record = getActiveAnamnesisPatientRecord();
  if(!record) return;
  clearTimeout(anamnesisSaveTimer);
  anamnesisSaveTimer = null;
  saveAnamnesisForm({ silent: true });
  setAnamnesisReportModalOpen(true);
}

async function copyStructuredAnamnesisReport(){
  const output = document.getElementById("anamnesis-report-output");
  if(!output) return;
  const text = String(output.value || "");
  if(!text) return;
  let copied = false;
  try{
    await navigator.clipboard.writeText(text);
    copied = true;
  }catch(e){
    try{
      output.focus();
      output.select();
      copied = document.execCommand("copy");
    }catch{}
  }
  const status = document.getElementById("anamnesis-report-copy-status");
  if(status){
    status.textContent = copied
      ? tOr("anamnesis_report_copied", "Copied to clipboard.")
      : tOr("anamnesis_report_copy_failed", "Copy failed. Select the report text and copy it manually.");
  }
}

function scheduleAnamnesisSave(){
  markAnamnesisSaveState("saving");
  updateAnamnesisDocumentationProgress();
  clearTimeout(anamnesisSaveTimer);
  anamnesisSaveTimer = setTimeout(saveAnamnesisForm, 300);
}

function readLocalAnamnesisRegistryState(){
  let records = [];
  try{
    const raw = localStorage.getItem(ANAMNESIS_PATIENTS_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if(Array.isArray(parsed)){
      records = parsed.map(record => createPatientAnamnesisRecord(record));
    }
  }catch(e){
    records = [];
  }
  if(records.length === 0){
    records = migrateLegacyAnamnesisPatients();
  }
  const sorted = records.sort((a, b)=> String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
  const storedActiveId = String(localStorage.getItem(ANAMNESIS_ACTIVE_PATIENT_KEY) || "").trim();
  return {
    records: sorted,
    activePatientId: sorted.some(record => record.id === storedActiveId) ? storedActiveId : (sorted[0] ? sorted[0].id : "")
  };
}

function persistAnamnesisRegistry(){
  const normalizedState = normalizeAnamnesisProfileState({
    records: anamnesisPatientRecords,
    activePatientId: activeAnamnesisPatientId
  });
  anamnesisPatientRecords = normalizedState.records;
  activeAnamnesisPatientId = normalizedState.activePatientId;
  localStorage.setItem(ANAMNESIS_PATIENTS_STORAGE_KEY, JSON.stringify(anamnesisPatientRecords));
  if(activeAnamnesisPatientId){
    localStorage.setItem(ANAMNESIS_ACTIVE_PATIENT_KEY, activeAnamnesisPatientId);
  } else {
    localStorage.removeItem(ANAMNESIS_ACTIVE_PATIENT_KEY);
  }
  if(isProfileSessionActive()){
    userProfile = ensureProfileShape(userProfile);
    const currentProfileState = normalizeAnamnesisProfileState(userProfile.anamnesis);
    const nextProfileState = normalizeAnamnesisProfileState({
      records: anamnesisPatientRecords,
      activePatientId: activeAnamnesisPatientId
    });
    if(JSON.stringify(currentProfileState) !== JSON.stringify(nextProfileState)){
      userProfile.anamnesis = {
        records: deepClone(nextProfileState.records),
        active_patient_id: nextProfileState.activePatientId
      };
      markProfileDirty();
      scheduleAnamnesisProfileSave();
    }
  }
}

function migrateLegacyAnamnesisPatients(){
  const migrated = [];
  let internalData = null;
  let psychiatryData = null;
  try{ internalData = JSON.parse(localStorage.getItem(ANAMNESIS_STORAGE_KEY) || "null"); }catch(e){ internalData = null; }
  try{ psychiatryData = JSON.parse(localStorage.getItem(ANAMNESIS_PSYCHIATRY_STORAGE_KEY) || "null"); }catch(e){ psychiatryData = null; }

  if(internalData && typeof internalData === "object"){
    migrated.push(createPatientAnamnesisRecord({
      name: internalData.ident_full_name || "Imported internal patient",
      age: parseAnamnesisAge(internalData.ident_age || internalData.ident_dob_age),
      anamnesisType: "internal",
      chiefComplaint: internalData.chief_complaint || "",
      notes: internalData.anamnesis_global_notes || "",
      anamnesisData: { internal: internalData }
    }));
  }
  if(psychiatryData && typeof psychiatryData === "object"){
    migrated.push(createPatientAnamnesisRecord({
      name: psychiatryData.patient_name || psychiatryData.ident_full_name || "Imported psychiatric patient",
      age: parseAnamnesisAge(psychiatryData.patient_age),
      anamnesisType: "psychiatric",
      chiefComplaint: psychiatryData.chief_complaint || "",
      notes: psychiatryData.anamnesis_global_notes || "",
      anamnesisData: { psychiatric: psychiatryData }
    }));
  }
  return migrated;
}

function loadAnamnesisRegistryFromStorage(){
  const localState = readLocalAnamnesisRegistryState();
  let nextState = localState;
  if(isProfileSessionActive()){
    const remoteState = normalizeAnamnesisProfileState(userProfile && userProfile.anamnesis);
    nextState = mergeAnamnesisRegistryStates(localState, remoteState);
    const normalizedRemoteState = normalizeAnamnesisProfileState(remoteState);
    if(JSON.stringify(normalizedRemoteState) !== JSON.stringify(nextState)){
      userProfile = ensureProfileShape(userProfile);
      userProfile.anamnesis = {
        records: deepClone(nextState.records),
        active_patient_id: nextState.activePatientId
      };
      markProfileDirty();
    }
  }
  anamnesisPatientRecords = nextState.records;
  activeAnamnesisPatientId = nextState.activePatientId;
  localStorage.setItem(ANAMNESIS_PATIENTS_STORAGE_KEY, JSON.stringify(anamnesisPatientRecords));
  if(activeAnamnesisPatientId){
    localStorage.setItem(ANAMNESIS_ACTIVE_PATIENT_KEY, activeAnamnesisPatientId);
  } else {
    localStorage.removeItem(ANAMNESIS_ACTIVE_PATIENT_KEY);
  }
}


const anamnesisWorkspaceUiState = {
  sectionObserver: null,
  activeSectionId: ""
};

function formatAnamnesisRegistryDate(rawDate){
  const date = new Date(rawDate || "");
  if(Number.isNaN(date.getTime())) return "—";
  try{
    return date.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  }catch(e){
    return date.toLocaleDateString();
  }
}

function updateAnamnesisRegistryOverview(){
  const count = document.getElementById("anamnesis-record-count");
  const latest = document.getElementById("anamnesis-last-updated");
  if(count) count.textContent = String(anamnesisPatientRecords.length);
  if(latest){
    const newest = anamnesisPatientRecords[0];
    latest.textContent = newest ? formatAnamnesisRegistryDate(newest.updatedAt || newest.createdAt) : "—";
  }
}

function getAnamnesisPatientSearchTerm(){
  const input = document.getElementById("anamnesis-patient-search");
  return String(input && input.value || "").trim().toLocaleLowerCase();
}

function getAnamnesisPatientInitials(record){
  const name = getAnamnesisRecordDisplayName(record);
  const words = String(name || "").trim().split(/\s+/).filter(Boolean);
  if(words.length === 0) return "PT";
  if(words.length === 1) return words[0].slice(0, 2).toLocaleUpperCase();
  return `${words[0][0] || ""}${words[words.length - 1][0] || ""}`.toLocaleUpperCase();
}

function getAnamnesisSectionTitle(section){
  if(!section) return "";
  const title = section.querySelector(":scope > summary strong, :scope > summary, :scope > h3");
  return normalizeAnamnesisText(title ? title.textContent : "");
}

function isAnamnesisSectionVisible(section){
  if(!section || section.classList.contains("hidden")) return false;
  return true;
}

function isAnamnesisFieldAnswered(el){
  if(!el || el.disabled || !el.name || el.type === "hidden") return false;
  const hiddenParent = el.closest(".hidden");
  if(hiddenParent) return false;
  if(el.type === "checkbox" || el.type === "radio") return !!el.checked;
  return String(el.value || "").trim().length > 0;
}

function isAnamnesisSectionStarted(section){
  if(!isAnamnesisSectionVisible(section)) return false;
  return [...section.querySelectorAll("input[name], textarea[name], select[name]")].some(isAnamnesisFieldAnswered);
}

function getActiveAnamnesisSections(){
  const form = getActiveAnamnesisForm();
  if(!form) return [];
  return [...form.children].filter(el => el && el.classList && el.classList.contains("anam-section") && isAnamnesisSectionVisible(el));
}

function markAnamnesisSaveState(state = "saved"){
  const host = document.getElementById("anamnesis-save-state");
  if(!host) return;
  const normalized = state === "saving" ? "saving" : "saved";
  host.dataset.state = normalized;
  const copy = host.querySelector("span:last-child");
  if(copy){
    copy.textContent = normalized === "saving"
      ? tOr("anamnesis_saving_state", "Saving changes…")
      : tOr("anamnesis_saved_locally_state", "Saved locally");
  }
}

function setActiveAnamnesisSection(sectionId){
  const nextId = String(sectionId || "");
  anamnesisWorkspaceUiState.activeSectionId = nextId;
  document.querySelectorAll("#anamnesis-section-nav-list .anamnesis-section-nav-item").forEach(btn=>{
    const active = btn.dataset.sectionTarget === nextId;
    btn.classList.toggle("is-active", active);
    if(active) btn.setAttribute("aria-current", "step");
    else btn.removeAttribute("aria-current");
  });
}

function updateAnamnesisDocumentationProgress(){
  const sections = getActiveAnamnesisSections();
  const progressFill = document.getElementById("anamnesis-progress-fill");
  const progressLabel = document.getElementById("anamnesis-progress-label");
  const detail = document.getElementById("anamnesis-progress-detail");
  const count = document.getElementById("anamnesis-section-count");
  const started = sections.filter(isAnamnesisSectionStarted);
  const percent = sections.length ? Math.round((started.length / sections.length) * 100) : 0;

  if(progressFill) progressFill.style.width = `${percent}%`;
  if(progressLabel) progressLabel.textContent = `${percent}% ${tOr("anamnesis_documented", "documented")}`;
  if(detail){
    detail.textContent = sections.length
      ? `${started.length} ${tOr("anamnesis_of", "of")} ${sections.length} ${tOr("anamnesis_sections_started", "sections contain information")}.`
      : tOr("anamnesis_start_hint", "Start with identification and the chief complaint.");
  }
  if(count) count.textContent = sections.length ? `${started.length}/${sections.length}` : "";

  sections.forEach(section=>{
    const startedSection = isAnamnesisSectionStarted(section);
    section.classList.toggle("anamnesis-section-started", startedSection);
    const btn = [...document.querySelectorAll("#anamnesis-section-nav-list .anamnesis-section-nav-item")]
      .find(item => item.dataset.sectionTarget === section.id);
    if(btn){
      btn.classList.toggle("is-started", startedSection);
      btn.classList.toggle("is-empty", !startedSection);
      const status = btn.querySelector(".anamnesis-section-nav-status");
      if(status){
        status.setAttribute("aria-label", startedSection
          ? tOr("anamnesis_section_started", "Section contains information")
          : tOr("anamnesis_section_empty", "Section is empty"));
      }
    }
  });
}

function focusAnamnesisSection(section){
  if(!section) return;
  if(section.tagName === "DETAILS") section.open = true;
  setActiveAnamnesisSection(section.id);
  try{
    section.scrollIntoView({ behavior: prefersReducedMotion() ? "auto" : "smooth", block: "start" });
  }catch(e){
    section.scrollIntoView();
  }
  const focusTarget = section.querySelector("input:not([type=hidden]), textarea, select, summary, h3");
  if(focusTarget && typeof focusTarget.focus === "function"){
    setTimeout(()=>{
      try{ focusTarget.focus({ preventScroll: true }); }catch(e){}
    }, prefersReducedMotion() ? 0 : 260);
  }
}

function rebuildAnamnesisSectionNavigator(){
  const navList = document.getElementById("anamnesis-section-nav-list");
  const record = getActiveAnamnesisPatientRecord();
  if(!navList) return;
  if(anamnesisWorkspaceUiState.sectionObserver){
    anamnesisWorkspaceUiState.sectionObserver.disconnect();
    anamnesisWorkspaceUiState.sectionObserver = null;
  }
  navList.innerHTML = "";
  if(!record){
    updateAnamnesisDocumentationProgress();
    return;
  }
  const form = getActiveAnamnesisForm();
  if(!form) return;
  const allSections = [...form.children].filter(el => el && el.classList && el.classList.contains("anam-section"));
  let visibleOrdinal = 0;
  allSections.forEach((section, index)=>{
    if(!section.id) section.id = `anamnesis-${activeAnamnesisTab}-section-${index + 1}`;
    if(!isAnamnesisSectionVisible(section)) return;
    visibleOrdinal += 1;
    const title = getAnamnesisSectionTitle(section) || `${tOr("anamnesis_section", "Section")} ${visibleOrdinal}`;
    const compactTitle = title.replace(/^\s*\d+\.?\s*/, "") || title;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "anamnesis-section-nav-item";
    btn.dataset.sectionTarget = section.id;
    btn.innerHTML = `<span class="anamnesis-section-nav-number">${String(visibleOrdinal).padStart(2, "0")}</span><span class="anamnesis-section-nav-label"></span><span class="anamnesis-section-nav-status" aria-hidden="true"></span>`;
    const label = btn.querySelector(".anamnesis-section-nav-label");
    if(label) label.textContent = compactTitle;
    btn.addEventListener("click", ()=>{
      focusAnamnesisSection(section);
      setAnamnesisSectionsDrawerOpen(false);
    });
    navList.appendChild(btn);
  });

  const visibleSections = getActiveAnamnesisSections();
  if(visibleSections.length){
    setActiveAnamnesisSection(visibleSections[0].id);
    if(typeof IntersectionObserver !== "undefined"){
      anamnesisWorkspaceUiState.sectionObserver = new IntersectionObserver(entries=>{
        const intersecting = entries
          .filter(entry => entry.isIntersecting)
          .sort((a, b)=> Math.abs(a.boundingClientRect.top) - Math.abs(b.boundingClientRect.top));
        if(intersecting[0]) setActiveAnamnesisSection(intersecting[0].target.id);
      }, { root: null, rootMargin: "-18% 0px -68% 0px", threshold: [0, 0.05, 0.25] });
      visibleSections.forEach(section => anamnesisWorkspaceUiState.sectionObserver.observe(section));
    }
  }
  updateAnamnesisDocumentationProgress();
}

function jumpToNextIncompleteAnamnesisSection(){
  const sections = getActiveAnamnesisSections();
  if(!sections.length) return;
  const currentIndex = sections.findIndex(section => section.id === anamnesisWorkspaceUiState.activeSectionId);
  const ordered = currentIndex >= 0
    ? [...sections.slice(currentIndex + 1), ...sections.slice(0, currentIndex + 1)]
    : sections;
  const target = ordered.find(section => !isAnamnesisSectionStarted(section)) || sections[0];
  focusAnamnesisSection(target);
}

function setAnamnesisWorkflowPickerValue(value){
  const normalized = normalizeAnamnesisType(value);
  const select = document.getElementById("anamnesis-new-type");
  if(select) select.value = normalized;
  document.querySelectorAll("[data-anamnesis-workflow]").forEach(btn=>{
    const selected = normalizeAnamnesisType(btn.dataset.anamnesisWorkflow) === normalized;
    btn.classList.toggle("is-selected", selected);
    btn.setAttribute("aria-checked", selected ? "true" : "false");
  });
}

function renderAnamnesisPatientList(){
  const list = document.getElementById("anamnesis-patient-list");
  if(!list) return;
  updateAnamnesisRegistryOverview();
  list.innerHTML = "";
  const query = getAnamnesisPatientSearchTerm();
  const visibleRecords = query
    ? anamnesisPatientRecords.filter(record => getAnamnesisRecordSummary(record).toLocaleLowerCase().includes(query))
    : anamnesisPatientRecords;

  if(anamnesisPatientRecords.length === 0){
    const empty = document.createElement("div");
    empty.className = "anamnesis-patient-empty";
    empty.innerHTML = `<strong>${tOr("anamnesis_no_patients_saved", "No patients saved yet.")}</strong><span class="muted">${tOr("anamnesis_empty_registry_copy", "Create the first record to start a structured patient history.")}</span>`;
    list.appendChild(empty);
    return;
  }
  if(visibleRecords.length === 0){
    const empty = document.createElement("div");
    empty.className = "anamnesis-patient-empty";
    empty.innerHTML = `<strong>${tOr("anamnesis_no_search_results", "No matching patients")}</strong><span class="muted">${tOr("anamnesis_try_search_again", "Try another name, workflow or chief complaint.")}</span>`;
    list.appendChild(empty);
    return;
  }

  for(const record of visibleRecords){
    const row = document.createElement("div");
    row.className = "anamnesis-patient-row";
    if(record.id === activeAnamnesisPatientId) row.classList.add("active");
    row.setAttribute("role", "listitem");
    row.dataset.patientId = record.id;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "anamnesis-patient-open";
    btn.dataset.patientId = record.id;

    const avatar = document.createElement("span");
    avatar.className = "anamnesis-patient-avatar";
    avatar.textContent = getAnamnesisPatientInitials(record);

    const content = document.createElement("span");
    content.className = "anamnesis-patient-card-copy";

    const heading = document.createElement("span");
    heading.className = "anamnesis-patient-card-heading";
    const title = document.createElement("strong");
    title.className = "anamnesis-patient-summary";
    title.textContent = getAnamnesisRecordDisplayName(record);
    const typeBadge = document.createElement("span");
    typeBadge.className = `anamnesis-patient-type-badge type-${normalizeAnamnesisType(record.anamnesisType)}`;
    typeBadge.textContent = getAnamnesisTypeLabel(record.anamnesisType);
    heading.append(title, typeBadge);

    const age = getAnamnesisRecordAgeLabel(record) || tOr("anamnesis_age_na", "Age n/a");
    const complaint = String(record.chiefComplaint || tOr("anamnesis_no_chief_complaint", "No chief complaint")).trim();
    const summary = document.createElement("span");
    summary.className = "anamnesis-patient-card-clinical";
    summary.innerHTML = `<span>${age}</span><span aria-hidden="true">•</span><span></span>`;
    const complaintEl = summary.querySelector("span:last-child");
    if(complaintEl) complaintEl.textContent = complaint;

    const meta = document.createElement("span");
    meta.className = "muted anamnesis-patient-updated";
    meta.textContent = `${tOr("anamnesis_updated", "Updated")} ${new Date(record.updatedAt || record.createdAt || nowIso()).toLocaleString()}`;

    content.append(heading, summary, meta);
    btn.append(avatar, content);
    btn.addEventListener("click", async ()=>{
      await openAnamnesisPatientRecord(record.id);
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "anamnesis-patient-delete";
    deleteBtn.dataset.patientId = record.id;
    deleteBtn.setAttribute("aria-label", tOr("anamnesis_delete_patient", "Delete patient"));
    deleteBtn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3h6l1 2h4v2H4V5h4l1-2zm1 7h2v8h-2zm4 0h2v8h-2zM7 10h2v8H7zm1 10h8a2 2 0 0 0 2-2V8H6v10a2 2 0 0 0 2 2z"/></svg>';
    deleteBtn.addEventListener("click", async (event)=>{
      event.preventDefault();
      event.stopPropagation();
      await deleteAnamnesisPatientRecord(record.id);
    });

    row.append(btn, deleteBtn);
    list.appendChild(row);
  }
}

function updateAnamnesisEditorChrome(record){
  const screen = document.getElementById("screen-anamnesis");
  const shell = document.querySelector("#screen-anamnesis .anamnesis-registry-shell");
  const registryCard = document.getElementById("anamnesis-registry-card");
  const editor = shell ? shell.querySelector(".anamnesis-editor") : null;
  const editorCard = document.getElementById("anamnesis-editor-card");
  const notesToggle = document.getElementById("anamnesis-notes-toggle");
  const sectionsToggle = document.getElementById("anamnesis-sections-toggle");
  const hasRecord = !!record;
  const showRegistry = !hasRecord || anamnesisPhoneRegistryVisible;
  const showEditor = hasRecord && !showRegistry;

  // Registry and record are separate views. Never render the patient list and
  // an anamnesis sheet at the same time.
  if(screen){
    screen.classList.toggle("anamnesis-record-open", showEditor);
    screen.classList.toggle("anamnesis-registry-view", showRegistry);
  }
  if(shell) shell.classList.toggle("is-editor-active", showEditor);
  if(registryCard) registryCard.classList.toggle("hidden", !showRegistry);
  if(editor) editor.classList.toggle("hidden", !showEditor);
  if(editorCard) editorCard.classList.toggle("hidden", !showEditor);
  if(notesToggle) notesToggle.hidden = !showEditor;
  if(sectionsToggle) sectionsToggle.hidden = !showEditor;
  if(!showEditor) closeAnamnesisSideDrawers();

  updateAnamnesisMobileHeader(showEditor ? record : null);
  if(!hasRecord){
    anamnesisPhoneRegistryVisible = true;
    setAnamnesisPhoneToolsOpen(false);
  }
  requestAnimationFrame(()=> syncAnamnesisMobileToolbar());
}

function populateAnamnesisMetaInputs(record){
  withAnamnesisSyncLock(()=>{
    const type = document.getElementById("anamnesis-patient-type");
    if(type) type.value = record ? normalizeAnamnesisType(record.anamnesisType) : "internal";
  });
}

function syncMetaToInternalForm(){
  return;
}

function syncInternalFormToMeta(targetName = ""){
  return;
}

async function setAnamnesisFormTab(tab){
  const nextTab = tab === "psychiatry" ? "psychiatry" : (tab === "pediatrics" ? "pediatrics" : (tab === "obstetric" ? "obstetric" : "internal"));
  activeAnamnesisTab = nextTab;
  const internalWrap = document.getElementById("anamnesis-form-internal-wrap");
  const psychiatryWrap = document.getElementById("anamnesis-form-psychiatry-wrap");
  const pediatricsWrap = document.getElementById("anamnesis-form-pediatrics-wrap");
  const obstetricWrap = document.getElementById("anamnesis-form-obstetric-wrap");
  if(internalWrap) internalWrap.classList.toggle("hidden", nextTab !== "internal");
  if(psychiatryWrap) psychiatryWrap.classList.toggle("hidden", nextTab !== "psychiatry");
  if(pediatricsWrap) pediatricsWrap.classList.toggle("hidden", nextTab !== "pediatrics");
  if(obstetricWrap) obstetricWrap.classList.toggle("hidden", nextTab !== "obstetric");
  if(nextTab === "psychiatry") await ensurePsychiatryAnamnesisFormBuilt();
  if(nextTab === "pediatrics") ensurePediatricsAnamnesisFormBuilt();
  if(nextTab === "obstetric") ensureObstetricAnamnesisFormBuilt();
  const activeForm = nextTab === "psychiatry"
    ? document.getElementById("anamnesis-psychiatry-form")
    : (nextTab === "pediatrics" ? document.getElementById("anamnesis-pediatrics-form") : (nextTab === "obstetric" ? document.getElementById("anamnesis-obstetric-form") : document.getElementById("anamnesis-form")));
  if(activeForm) await enhanceAnamnesisQuestionHelp(activeForm);
}


function installAnamnesisWorkflowParity(form, type){
  installSpecialtyParity(form, type, document.getElementById("anamnesis-form"), {
    register(rowsId, prefix){
      const cfg = getRepeaterConfigByRowsId(rowsId);
      if(cfg && !getRepeaterConfigByRowsId(prefix + rowsId)) ANAMNESIS_REPEATERS.push({ ...cfg, rowsId: prefix + cfg.rowsId, addId: prefix + cfg.addId, prefix: prefix + cfg.prefix });
    },
    onDobChange: syncAgeFromDob,
    onHeaderChange: updateAnamnesisMobileHeaderPreview,
    onProgress: updateAnamnesisDocumentationProgress
  });
  bindAllAnamnesisRepeaterButtons();
}

function ensureObstetricAnamnesisFormBuilt(){
  const form = document.getElementById("anamnesis-obstetric-form");
  if(!form || form.dataset.ready === "1") return;
  buildObstetricAnamnesisForm(form, buildSharedIdentificationSection, buildSharedChiefComplaintSection, (sectionsChanged)=>{
    if(sectionsChanged) rebuildAnamnesisSectionNavigator();
    else updateAnamnesisDocumentationProgress();
    scheduleAnamnesisSave();
  });
  installAnamnesisWorkflowParity(form, "obstetric");
}
async function loadObstetricAnamnesisForm(data = null){
  ensureObstetricAnamnesisFormBuilt();
  const form = document.getElementById("anamnesis-obstetric-form");
  if(!form) return;
  prepareObstetricFormForData(form, data, ()=>{
    updateObstetricUi(form);
    rebuildAnamnesisSectionNavigator();
    scheduleAnamnesisSave();
  });
  initAnamnesisRepeaters(data, form);
  if(data && typeof data === "object") applyAnamnesisData(form, data);
  refreshSpecialtyParity(form, "obstetric");
  updateObstetricUi(form);
  revealRecordedObstetricDetails(form);
  syncAgeFromDob(form);
  enhanceAnamnesisSections(form);
  applyObstetricLanguage(form);
  await enhanceAnamnesisQuestionHelp(form);
  refreshAnamnesisInputMode();
}
function clearObstetricAnamnesisForm(){
  const form = document.getElementById("anamnesis-obstetric-form");
  if(!form) return;
  prepareObstetricFormForData(form, {}, null);
  initAnamnesisRepeaters(null, form);
  form.reset();
  refreshSpecialtyParity(form, "obstetric");
  updateObstetricUi(form);
}

async function loadInternalAnamnesisForm(data = null){
  const form = document.getElementById('anamnesis-form');
  if(!form) return;
  if(anamnesisDictionaryById.size === 0){
    try{ await loadAnamnesisDictionary(); }catch(e){}
  }
  form.reset();
  if(!data || typeof data !== "object"){
    initAnamnesisRepeaters(null, form);
    updatePlannedOperationVisibility();
    updatePmhAnaesthesiaVisibility(form);
    normalizeEmploymentSelection();
    normalizeMaritalSelection();
    normalizeLivingSelection();
    normalizeParentsAliveSelection();
    normalizeHousingSelection();
    updateHousingVisibility();
    updateMedicationConditionalVisibility();
    updateMedicationDetailsVisibility();
    updateBloodTransfusionVisibility();
    updateGynecologicalVisibility(form);
    updateHpiRadiationVisibility();
    updateAutomaticBmi(form);
    updateSplExaminationRegionVisibility(form);
    applyAnamnesisTranslationsToDom();
    enhanceAnamnesisSections(form);
    await enhanceAnamnesisQuestionHelp(form);
    refreshAnamnesisInputMode();
    return;
  }
  initAnamnesisRepeaters(data, form);
  applyAnamnesisData(form, data);
  // Backward compatibility: older saved records predate the explicit previous-operations Yes/No field.
  if(!Object.prototype.hasOwnProperty.call(data, "pmh_previous_operations")){
    const hasLegacyOperation = Object.entries(data).some(([key, value]) =>
      /^pmh_operations_(?:date|procedure|outcome)_\d+$/.test(key) && String(value || "").trim()
    );
    const hasLegacyAnaesthesia = data.pmh_anesthesia_previous === "yes" || Object.entries(data).some(([key, value]) =>
      /^pmh_anesthesia_/.test(key) && key !== "pmh_anesthesia_previous" && (value === true || String(value || "").trim())
    );
    if(hasLegacyOperation || hasLegacyAnaesthesia){
      const yes = form.querySelector('input[name="pmh_previous_operations"][value="yes"]');
      if(yes) yes.checked = true;
    }
  }
  updatePlannedOperationVisibility();
  updatePmhAnaesthesiaVisibility(form);
  normalizeEmploymentSelection();
  normalizeMaritalSelection();
  normalizeLivingSelection();
  normalizeParentsAliveSelection();
  normalizeHousingSelection();
  updateHousingVisibility();
  updateMedicationConditionalVisibility();
  updateMedicationDetailsVisibility();
  updateBloodTransfusionVisibility();
  updateGynecologicalVisibility(form);
  updateHpiRadiationVisibility();
  inferLegacySplExaminationStatus(form, data);
  normalizeSplExaminationSelections(form);
  updateAutomaticBmi(form);
  syncAgeFromDob(form);
  applyAnamnesisTranslationsToDom();
  enhanceAnamnesisSections(form);
  await enhanceAnamnesisQuestionHelp(form);
  refreshAnamnesisInputMode();
}

async function loadPsychiatryAnamnesisForm(data = null){
  await ensurePsychiatryAnamnesisFormBuilt();
  const form = document.getElementById("anamnesis-psychiatry-form");
  if(!form) return;
  form.reset();
  initAnamnesisRepeaters(data, form);
  if(data) applyAnamnesisData(form, data);
  refreshSpecialtyParity(form, "psychiatry");
  syncAgeFromDob(form);
  enhanceAnamnesisSections(form);
  await enhanceAnamnesisQuestionHelp(form);
  refreshAnamnesisInputMode();
}

async function loadPediatricsAnamnesisForm(data = null){
  ensurePediatricsAnamnesisFormBuilt();
  const form = document.getElementById("anamnesis-pediatrics-form");
  if(!form) return;
  form.reset();
  initAnamnesisRepeaters(data, form);
  if(data) applyAnamnesisData(form, data);
  refreshSpecialtyParity(form, "pediatrics");
  applyAnamnesisTranslationsToDom();
  updatePediatricsMedicationConditionalVisibility();
  updatePediatricsMedicationDetailsVisibility();
  updatePediatricsPlannedOperationVisibility();
  updatePediatricsBloodTransfusionVisibility();
  syncAgeFromDob(form);
  enhanceAnamnesisSections(form);
  await enhanceAnamnesisQuestionHelp(form);
  refreshAnamnesisInputMode();
}


document.addEventListener("click", (event)=>{
  if(!anamnesisQuestionPopoverEl || anamnesisQuestionPopoverEl.classList.contains("hidden")) return;
  const target = event.target instanceof Element ? event.target : null;
  if(target && (target.closest(".anam-question-popover") || target.closest(".anam-question-help-button"))) return;
  closeAnamnesisQuestionPopover();
});
document.addEventListener("keydown", (event)=>{
  if(event.key === "Escape") closeAnamnesisQuestionPopover();
});
window.addEventListener("resize", ()=>{
  if(anamnesisQuestionActiveAnchor) positionAnamnesisQuestionPopover(anamnesisQuestionActiveAnchor);
});
document.addEventListener("scroll", ()=>{
  if(anamnesisQuestionActiveAnchor) positionAnamnesisQuestionPopover(anamnesisQuestionActiveAnchor);
}, true);

async function loadAnamnesisForm(){
  const record = getActiveAnamnesisPatientRecord();
  const status = document.getElementById("anamnesis-status");
  if(status) status.textContent = "";
  updateAnamnesisEditorChrome(record);
  populateAnamnesisMetaInputs(record);
  const notes = document.getElementById("anamnesis-notes-text");
  if(!record){
    if(notes) notes.value = "";
    await setAnamnesisFormTab("internal");
    await loadInternalAnamnesisForm(null);
    updateAnamnesisMobileHeaderPreview();
    rebuildAnamnesisSectionNavigator();
    markAnamnesisSaveState("saved");
    return;
  }

  const type = normalizeAnamnesisType(record.anamnesisType);
  await setAnamnesisFormTab(getAnamnesisFormTabByType(type));
  const bucket = normalizeAnamnesisDataByType(record.anamnesisData, type);
  const sharedData = extractSharedAnamnesisFields(record.sharedFields);
  if(activeAnamnesisTab === "psychiatry"){
    await loadPsychiatryAnamnesisForm(mergeSharedFieldsIntoData(bucket.psychiatric || null, sharedData));
  } else if(activeAnamnesisTab === "pediatrics"){
    await loadPediatricsAnamnesisForm(mergeSharedFieldsIntoData(bucket.pediatrics || null, sharedData));
  } else if(activeAnamnesisTab === "obstetric"){
    await loadObstetricAnamnesisForm(mergeSharedFieldsIntoData(bucket.obstetric || null, sharedData));
  } else {
    const internalData = type === "pediatrics" ? (bucket.pediatrics || null) : (bucket.internal || null);
    await loadInternalAnamnesisForm(mergeSharedFieldsIntoData(internalData, sharedData));
    syncMetaToInternalForm();
  }
  if(notes) notes.value = record.notes || "";
  updateAnamnesisMobileHeaderPreview();
  rebuildAnamnesisSectionNavigator();
  markAnamnesisSaveState("saved");
}

function upsertAnamnesisRecord(record){
  const index = anamnesisPatientRecords.findIndex(item => item.id === record.id);
  if(index === -1) anamnesisPatientRecords.unshift(record);
  else anamnesisPatientRecords.splice(index, 1, record);
  anamnesisPatientRecords.sort((a, b)=> String(b.updatedAt || "").localeCompare(String(a.updatedAt || "")));
}

function mergeAnamnesisRepeaterData(previous, collected, form){
  const result = {...(previous || {})};
  for(const cfg of ANAMNESIS_REPEATERS){
    if(!form.querySelector(`[id="${cfg.rowsId}"]`)) continue;
    const pattern = new RegExp(`^${cfg.prefix}_[a-z_]+_\\d+$`);
    for(const key of Object.keys(result)) if(pattern.test(key) && !(key in collected)) delete result[key];
  }
  return {...result, ...collected};
}

function saveAnamnesisForm(opts = {}){
  const { silent = false, forcedType = "" } = opts;
  const record = getActiveAnamnesisPatientRecord();
  if(!record) return;
  const formType = normalizeAnamnesisType(forcedType || record.anamnesisType);
  const formTab = getAnamnesisFormTabByType(formType);
  const form = formTab === "psychiatry"
    ? document.getElementById("anamnesis-psychiatry-form")
    : (formTab === "pediatrics"
      ? document.getElementById("anamnesis-pediatrics-form")
      : (formTab === "obstetric" ? document.getElementById("anamnesis-obstetric-form") : document.getElementById("anamnesis-form")));
  if(!form) return;

  const notes = document.getElementById("anamnesis-notes-text");
  const typeInput = document.getElementById("anamnesis-patient-type");
  const nextRecordType = forcedType ? record.anamnesisType : (typeInput ? typeInput.value : record.anamnesisType);
  const collected = collectAnamnesisData(form);
  if(notes) collected.anamnesis_global_notes = notes.value;
  const sharedFields = extractSharedAnamnesisFields(collected);
  const existingBuckets = normalizeAnamnesisDataByType(record.anamnesisData, record.anamnesisType);

  const nextRecord = createPatientAnamnesisRecord({
    ...record,
    name: collected.ident_full_name || record.name,
    age: collected.ident_age || record.age,
    anamnesisType: nextRecordType,
    chiefComplaint: collected.chief_complaint || record.chiefComplaint,
    notes: notes ? notes.value : record.notes,
    updatedAt: nowIso(),
    sharedFields,
    anamnesisData: {
      internal: mergeSharedFieldsIntoData(existingBuckets.internal, sharedFields),
      psychiatric: mergeSharedFieldsIntoData(existingBuckets.psychiatric, sharedFields),
      pediatrics: mergeSharedFieldsIntoData(existingBuckets.pediatrics, sharedFields),
      obstetric: mergeSharedFieldsIntoData(existingBuckets.obstetric, sharedFields),
      [formType]: mergeSharedFieldsIntoData(formType === "obstetric" ? mergeObstetricData(mergeAnamnesisRepeaterData(existingBuckets[formType], collected, form), collected) : mergeAnamnesisRepeaterData(existingBuckets[formType], collected, form), sharedFields)
    }
  });

  if(!nextRecord.chiefComplaint && collected.chief_complaint){
    nextRecord.chiefComplaint = String(collected.chief_complaint || "").trim();
  }
  if(!nextRecord.name && collected.ident_full_name){
    nextRecord.name = String(collected.ident_full_name || "").trim();
  }
  if(nextRecord.age === null && collected.ident_age){
    nextRecord.age = parseAnamnesisAge(collected.ident_age);
  }

  upsertAnamnesisRecord(nextRecord);
  activeAnamnesisPatientId = nextRecord.id;
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  updateAnamnesisEditorChrome(nextRecord);
  markAnamnesisSaveState("saved");
  updateAnamnesisDocumentationProgress();
  if(!silent){
    const status = document.getElementById("anamnesis-status");
    if(status) status.textContent = t("anam_saved_locally") || "Saved locally.";
  }
}

function clearInternalAnamnesisForm(){
  const form = document.getElementById('anamnesis-form');
  if(form) form.reset();
  if(form) initAnamnesisRepeaters(null, form);
  updatePlannedOperationVisibility();
  normalizeEmploymentSelection();
  normalizeMaritalSelection();
  normalizeLivingSelection();
  normalizeParentsAliveSelection();
  normalizeHousingSelection();
  updateHousingVisibility();
  updateMedicationConditionalVisibility();
  updateMedicationDetailsVisibility();
  updateBloodTransfusionVisibility();
  updateHpiRadiationVisibility();
}

function clearPsychiatryAnamnesisForm(){
  const form = document.getElementById("anamnesis-psychiatry-form");
  if(form){ form.reset(); initAnamnesisRepeaters(null, form); refreshSpecialtyParity(form, "psychiatry"); }
}

function clearPediatricsAnamnesisForm(){
  const form = document.getElementById("anamnesis-pediatrics-form");
  if(form){ form.reset(); initAnamnesisRepeaters(null, form); refreshSpecialtyParity(form, "pediatrics"); }
}

function clearAnamnesisForm(){
  const record = getActiveAnamnesisPatientRecord();
  if(!record) return;
  const type = normalizeAnamnesisType(record.anamnesisType);
  if(getAnamnesisFormTabByType(type) === "psychiatry") clearPsychiatryAnamnesisForm();
  else if(getAnamnesisFormTabByType(type) === "pediatrics") clearPediatricsAnamnesisForm();
  else if(getAnamnesisFormTabByType(type) === "obstetric") clearObstetricAnamnesisForm();
  else clearInternalAnamnesisForm();
  const notes = document.getElementById("anamnesis-notes-text");
  if(notes) notes.value = "";
  const nextRecord = createPatientAnamnesisRecord({
    ...record,
    name: "",
    age: null,
    chiefComplaint: "",
    notes: "",
    sharedFields: {},
    updatedAt: nowIso(),
    anamnesisData: {
      internal: {},
      psychiatric: {},
      pediatrics: {},
      obstetric: {},
      [type]: {}
    }
  });
  upsertAnamnesisRecord(nextRecord);
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  rebuildAnamnesisSectionNavigator();
  markAnamnesisSaveState("saved");
  const status = document.getElementById("anamnesis-status");
  if(status) status.textContent = t("anam_cleared") || "Cleared.";
}

async function openAnamnesisPatientRecord(id){
  const record = getAnamnesisPatientRecordById(id);
  if(!record) return;
  if(activeAnamnesisPatientId && activeAnamnesisPatientId !== id && !anamnesisPhoneRegistryVisible){
    saveAnamnesisForm({ silent: true });
  }
  anamnesisPhoneRegistryVisible = false;
  setAnamnesisPhoneToolsOpen(false);
  activeAnamnesisPatientId = id;
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  await loadAnamnesisForm();
}

async function deleteAnamnesisPatientRecord(id){
  const record = getAnamnesisPatientRecordById(id);
  if(!record) return;
  const summary = getAnamnesisRecordSummary(record);
  const confirmText = tOr("anamnesis_delete_confirm", "Delete this patient record? This cannot be undone.");
  if(!confirm(`${confirmText}\n\n${summary}`)) return;

  anamnesisPatientRecords = anamnesisPatientRecords.filter(item => item.id !== id);
  if(activeAnamnesisPatientId === id){
    activeAnamnesisPatientId = "";
  }
  anamnesisPhoneRegistryVisible = true;
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  await loadAnamnesisForm();
}

function closeActiveAnamnesisPatient(){
  saveAnamnesisForm({ silent: true });
  anamnesisPhoneRegistryVisible = true;
  setAnamnesisPhoneToolsOpen(false);
  activeAnamnesisPatientId = "";
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  loadAnamnesisForm();
  requestAnimationFrame(()=> focusAnamnesisRegistryList());
}

async function createAnamnesisPatientRecord(seed = {}){
  const record = createPatientAnamnesisRecord(seed);
  anamnesisPatientRecords.unshift(record);
  anamnesisPhoneRegistryVisible = false;
  setAnamnesisPhoneToolsOpen(false);
  activeAnamnesisPatientId = record.id;
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  await loadAnamnesisForm();
}

function initializeAnamnesisRegistry(){
  if(anamnesisRegistryInitialized) return;
  loadAnamnesisRegistryFromStorage();
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  // Every visit to Anamnesis starts at the registry, even if the last active
  // patient id is still persisted. The patient only opens after an explicit
  // selection, which prevents the editor from unexpectedly replacing the list.
  anamnesisPhoneRegistryVisible = true;
  updateAnamnesisEditorChrome(getActiveAnamnesisPatientRecord());
  applyAnamnesisLayoutMode();
  refreshAnamnesisInputMode();
  anamnesisRegistryInitialized = true;
}

async function handleAnamnesisTypeChange(nextType){
  const record = getActiveAnamnesisPatientRecord();
  if(!record) return false;
  const normalizedNextType = normalizeAnamnesisType(nextType);
  const previousType = normalizeAnamnesisType(record.anamnesisType);
  const typeInput = document.getElementById("anamnesis-patient-type");
  if(previousType === normalizedNextType){
    if(typeInput) typeInput.value = previousType;
    return true;
  }

  // Keep the currently loaded form authoritative while the user decides.
  if(typeInput) typeInput.value = previousType;
  clearTimeout(anamnesisSaveTimer);
  anamnesisSaveTimer = null;

  const currentForm = getActiveAnamnesisForm();
  // Persist the current answers first so Cancel is truly non-destructive.
  saveAnamnesisForm({ silent: true, forcedType: previousType });
  const needsConfirmation = hasNonSharedAnamnesisContent(currentForm);
  if(needsConfirmation){
    const accepted = await requestAnamnesisTypeSwitchConfirmation(previousType, normalizedNextType);
    if(!accepted){
      if(typeInput) typeInput.value = previousType;
      updateAnamnesisMobileHeaderPreview();
      return false;
    }
  }

  const currentRecord = getActiveAnamnesisPatientRecord();
  if(!currentRecord) return false;
  const collected = currentForm ? collectAnamnesisData(currentForm) : {};
  const sharedFields = {
    ...extractSharedAnamnesisFields(currentRecord.sharedFields),
    ...extractSharedAnamnesisFields(collected)
  };
  const sharedOnlyBucket = mergeSharedFieldsIntoData({}, sharedFields);
  const updatedRecord = createPatientAnamnesisRecord({
    ...currentRecord,
    name: Object.prototype.hasOwnProperty.call(sharedFields, "ident_full_name") ? sharedFields.ident_full_name : currentRecord.name,
    age: Object.prototype.hasOwnProperty.call(sharedFields, "ident_age") ? sharedFields.ident_age : currentRecord.age,
    chiefComplaint: Object.prototype.hasOwnProperty.call(sharedFields, "chief_complaint") ? sharedFields.chief_complaint : currentRecord.chiefComplaint,
    anamnesisType: normalizedNextType,
    notes: "",
    sharedFields,
    anamnesisData: {
      internal: { ...sharedOnlyBucket },
      psychiatric: { ...sharedOnlyBucket },
      pediatrics: { ...sharedOnlyBucket },
      obstetric: { ...sharedOnlyBucket }
    },
    updatedAt: nowIso()
  });

  upsertAnamnesisRecord(updatedRecord);
  persistAnamnesisRegistry();
  renderAnamnesisPatientList();
  await loadAnamnesisForm();
  const status = document.getElementById("anamnesis-status");
  if(status){
    status.textContent = tOr("anamnesis_switch_workflow_done", "Anamnesis type changed. Identification and Chief Complaint were kept.");
  }
  return true;
}

async function ensureAnamnesisRegistryReady(){
  initializeAnamnesisRegistry();
  if(getActiveAnamnesisPatientRecord()){
    await loadAnamnesisForm();
    return;
  }
  await loadAnamnesisForm();
}

function applyTextSize(step, opts = {}){
  const { persist = true, syncProfile = true } = opts;
  const clamped = Math.max(1, Math.min(7, Number(step) || 4));
  const px = TEXT_SIZES[clamped - 1] || 16;
  const scale = px / 16;
  document.documentElement.style.setProperty('--base-font-size', px + 'px');
  document.documentElement.style.setProperty('--text-scale', String(scale));
  document.body.style.setProperty('--base-font-size', px + 'px');
  document.body.style.setProperty('--text-scale', String(scale));
  if(persist){
    localStorage.setItem(TEXT_SIZE_KEY, String(clamped));
  }
  if(syncProfile && isProfileSessionActive()){
    userProfile.settings.text_size = String(clamped);
    markProfileDirty();
  }
}

let lastTextSizePhonePreset = null;

function normalizeTextSizeStep(raw, fallback = 4){
  return String(Math.max(1, Math.min(7, Number(raw) || fallback)));
}

function isPhoneTextSizeViewport(){
  const width = Math.round(window.visualViewport && window.visualViewport.width ? window.visualViewport.width : window.innerWidth || 0);
  return width <= 760;
}

function syncTextSizeForViewport(opts = {}){
  const { force = false } = opts;
  const isPhone = isPhoneTextSizeViewport();
  if(!force && lastTextSizePhonePreset === isPhone) return;
  const preferred = normalizeTextSizeStep(localStorage.getItem(TEXT_SIZE_KEY) || '4');
  applyTextSize(preferred, { persist: false, syncProfile: false });
  const sizeSlider = document.getElementById('text-size-slider');
  if(sizeSlider) sizeSlider.value = preferred;
  lastTextSizePhonePreset = isPhone;
}

const SCREEN_TRANSITION_MS = 210;
let currentScreenId = "";
let navStack = [];

function prefersReducedMotion(){
  return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

function focusScreenPrimaryTarget(screenEl){
  if(!screenEl) return;
  const firstInput = screenEl.querySelector("input, select, textarea");
  const firstHeading = screenEl.querySelector("h2");
  const fallback = screenEl.querySelector("button, [tabindex]");
  const target = firstInput || firstHeading || fallback;
  if(!target) return;
  if(target.tagName && target.tagName.toLowerCase() === "h2" && !target.hasAttribute("tabindex")){
    target.setAttribute("tabindex", "-1");
  }
  try{ target.focus({ preventScroll: true }); }catch(e){}
}

function resetScreenScrollPosition(screenEl){
  const main = document.querySelector("main");
  const docEl = document.documentElement;
  const body = document.body;
  const scrollingEl = document.scrollingElement;
  const reset = ()=>{
    try{
      if(main) main.scrollTo({ top: 0, left: 0, behavior: "auto" });
    }catch(e){}
    try{
      if(scrollingEl) scrollingEl.scrollTo({ top: 0, left: 0, behavior: "auto" });
    }catch(e){}
    try{
      if(docEl){
        docEl.scrollTop = 0;
        docEl.scrollLeft = 0;
      }
      if(body){
        body.scrollTop = 0;
        body.scrollLeft = 0;
      }
    }catch(e){}
    try{
      window.scrollTo({ top: 0, left: 0, behavior: "auto" });
    }catch(e){}
    if(!screenEl) return;
    try{
      screenEl.scrollTop = 0;
      screenEl.scrollLeft = 0;
    }catch(e){}
    screenEl.querySelectorAll("*").forEach(el=>{
      if(!(el instanceof HTMLElement)) return;
      const tag = String(el.tagName || "").toLowerCase();
      if(tag === "textarea" || tag === "input" || tag === "select") return;
      const canScrollY = el.scrollHeight - el.clientHeight > 8;
      const canScrollX = el.scrollWidth - el.clientWidth > 8;
      if(!canScrollY && !canScrollX) return;
      try{
        el.scrollTop = 0;
        el.scrollLeft = 0;
      }catch(e){}
    });
  };
  reset();
  requestAnimationFrame(reset);
  setTimeout(reset, 80);
  setTimeout(reset, 180);
}

function finalizeHiddenScreen(el){
  if(!el) return;
  el.classList.remove("is-active");
  el.classList.remove("is-exiting");
  el.classList.add("hidden");
  el.setAttribute("aria-hidden", "true");
  try{ el.inert = true; }catch(e){}
}

function switchScreen(id, opts = {}){
  const { updateHistory = true, replaceHistory = false } = opts;
  const nextEl = document.getElementById(id);
  if(!nextEl) return;

  if(!currentScreenId){
    const visible = document.querySelector(".screen:not(.hidden)");
    currentScreenId = visible ? String(visible.id || "") : "";
  }

  const prevId = String(currentScreenId || "");
  const prevEl = prevId ? document.getElementById(prevId) : null;
  const sameScreen = prevEl && prevEl === nextEl;
  const animate = !prefersReducedMotion();

  if(!sameScreen){
    nextEl.classList.remove("hidden");
    nextEl.classList.remove("is-exiting");
    nextEl.setAttribute("aria-hidden", "false");
    try{ nextEl.inert = false; }catch(e){}
    if(animate){
      nextEl.classList.remove("is-active");
      // Ensure class change is committed before activating transition.
      void nextEl.offsetHeight;
      requestAnimationFrame(()=> nextEl.classList.add("is-active"));
    } else {
      nextEl.classList.add("is-active");
    }

    if(prevEl){
      prevEl.classList.remove("is-active");
      prevEl.classList.add("is-exiting");
      prevEl.setAttribute("aria-hidden", "true");
      try{ prevEl.inert = true; }catch(e){}
      if(animate){
        let done = false;
        const cleanup = ()=>{
          if(done) return;
          done = true;
          prevEl.removeEventListener("transitionend", onEnd);
          finalizeHiddenScreen(prevEl);
        };
        const onEnd = (event)=>{
          if(event && event.target !== prevEl) return;
          cleanup();
        };
        prevEl.addEventListener("transitionend", onEnd, { once: true });
        setTimeout(cleanup, SCREEN_TRANSITION_MS + 80);
      } else {
        finalizeHiddenScreen(prevEl);
      }
    }

    currentScreenId = id;
    resetScreenScrollPosition(nextEl);
    setTimeout(()=> focusScreenPrimaryTarget(nextEl), animate ? 60 : 0);
  } else {
    nextEl.classList.remove("hidden");
    nextEl.classList.remove("is-exiting");
    nextEl.classList.add("is-active");
    nextEl.setAttribute("aria-hidden", "false");
    try{ nextEl.inert = false; }catch(e){}
    currentScreenId = id;
    resetScreenScrollPosition(nextEl);
  }

  // Persist current view in the URL using clean path routes.
  const targetPath = buildAppPathForRoute(getRouteForScreen(id));
  const currentPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if(updateHistory && currentPath !== targetPath){
    if(replaceHistory) history.replaceState(null, "", targetPath);
    else history.pushState(null, "", targetPath);
  }

  // Persist per tab session: survives refresh, resets after tab/browser close.
  try{ sessionStorage.setItem(NAV_SESSION_KEY, id); }catch(e){}
}

function updateHeaderNavUI(){
  const backBtn = document.getElementById("header-back");
  if(!backBtn) return;
  const isMenu = String(currentScreenId || "") === "screen-menu";
  backBtn.classList.toggle("hidden", isMenu);
  backBtn.disabled = isMenu;
}

function goHeaderBack(){
  const current = String(currentScreenId || "");
  if(current === "screen-menu") return;
  if(current === "screen-submenu"){
    // Home is the top of the authenticated/guest workspace. The login menu is
    // only an entry/logout destination, not a normal Back destination.
    return;
  }
  const prev = navStack.length ? navStack.pop() : "";
  if(prev){
    showScreen(prev, { skipNavStack: true });
  } else {
    showScreen("screen-submenu", { skipNavStack: true });
  }
}

function showScreen(id, opts = {}){
  const { replaceNav = false, skipNavStack = false, ...switchOpts } = opts || {};
  const visible = currentScreenId || (document.querySelector(".screen:not(.hidden)") && document.querySelector(".screen:not(.hidden)").id) || "";
  if(!skipNavStack && visible && id !== visible){
    if(replaceNav){
      if(navStack.length){
        navStack[navStack.length - 1] = visible;
      } else {
        navStack.push(visible);
      }
    } else {
      navStack.push(visible);
    }
    if(navStack.length > 120){
      navStack = navStack.slice(navStack.length - 120);
    }
  }
  switchScreen(id, switchOpts);
  if(id === "screen-menu"){
    const main = document.querySelector("main");
    const menu = document.getElementById("screen-menu");
    const resetMenuTop = ()=>{
      try{
        if(main) main.scrollTo({ top: 0, behavior: "auto" });
        if(menu){
          menu.scrollTop = 0;
          menu.scrollLeft = 0;
        }
      }catch(e){}
    };
    resetMenuTop();
    requestAnimationFrame(resetMenuTop);
    setTimeout(resetMenuTop, 80);
    setTimeout(resetMenuTop, 180);
  }
  if(id === "screen-entry") renderAttachmentsList();
  updateHeaderNavUI();
  syncLayoutMetrics();
}

function syncLayoutMetrics(){
  const header = document.querySelector("header");
  const h = header ? Math.ceil(header.getBoundingClientRect().height || 74) : 74;
  document.documentElement.style.setProperty("--header-h", `${h}px`);
}

function initScreenStates(){
  document.querySelectorAll(".screen").forEach(screen=>{
    const hidden = screen.classList.contains("hidden");
    screen.setAttribute("aria-hidden", hidden ? "true" : "false");
    try{ screen.inert = hidden; }catch(e){}
    screen.classList.remove("is-exiting");
    if(hidden) screen.classList.remove("is-active");
    else screen.classList.add("is-active");
  });
  const visible = document.querySelector(".screen:not(.hidden)");
  currentScreenId = visible ? String(visible.id || "") : "";
  updateHeaderNavUI();
  document.body.classList.add("ui-motion-ready");
}

function initButtonRipples(){
  document.addEventListener("pointerdown", (event)=>{
    if(typeof event.button === "number" && event.button !== 0) return;
    if(prefersReducedMotion()) return;
    const target = event.target instanceof Element ? event.target.closest("button") : null;
    if(!target) return;
    if(target.classList.contains("linklike")) return;
    const rect = target.getBoundingClientRect();
    const ripple = document.createElement("span");
    ripple.className = "button-ripple";
    ripple.style.left = `${event.clientX - rect.left}px`;
    ripple.style.top = `${event.clientY - rect.top}px`;
    target.appendChild(ripple);
    ripple.addEventListener("animationend", ()=> ripple.remove(), { once: true });
  }, { passive: true });
}

const fieldMarqueeStates = new WeakMap();

function isMarqueeInput(el){
  if(!(el instanceof HTMLInputElement)) return false;
  const t = String(el.type || "text").toLowerCase();
  return t === "text" || t === "search" || t === "email" || t === "url" || t === "tel" || t === "";
}

function measureTextWidthForElement(el, text){
  const value = String(text || "");
  if(!value) return 0;
  const cs = window.getComputedStyle(el);
  const canvas = measureTextWidthForElement.canvas || (measureTextWidthForElement.canvas = document.createElement("canvas"));
  const ctx = canvas.getContext("2d");
  if(!ctx) return 0;
  const fontStyle = cs.fontStyle || "normal";
  const fontVariant = cs.fontVariant || "normal";
  const fontWeight = cs.fontWeight || "400";
  const fontSize = cs.fontSize || "16px";
  const fontFamily = cs.fontFamily || "sans-serif";
  ctx.font = `${fontStyle} ${fontVariant} ${fontWeight} ${fontSize} ${fontFamily}`;
  return ctx.measureText(value).width;
}

function getFieldVisibleTextWidth(el){
  const cs = window.getComputedStyle(el);
  const pl = parseFloat(cs.paddingLeft || "0") || 0;
  const pr = parseFloat(cs.paddingRight || "0") || 0;
  return Math.max(0, el.clientWidth - pl - pr - 2);
}

function getFieldOverflowText(el){
  if(el instanceof HTMLInputElement){
    const value = String(el.value || "");
    if(value) return value;
    return String(el.placeholder || "");
  }
  if(el instanceof HTMLSelectElement){
    const option = el.selectedOptions && el.selectedOptions.length ? el.selectedOptions[0] : null;
    return option ? String(option.textContent || "").trim() : "";
  }
  return "";
}

function fieldTextOverflows(el){
  if(!(el instanceof HTMLElement)) return false;
  if(el.clientWidth <= 0) return false;
  const text = getFieldOverflowText(el);
  if(!text) return false;
  const textWidth = measureTextWidthForElement(el, text);
  const visibleWidth = getFieldVisibleTextWidth(el);
  return textWidth > visibleWidth + 4;
}

function stopFieldMarquee(el){
  const state = fieldMarqueeStates.get(el);
  if(state && state.rafId){
    cancelAnimationFrame(state.rafId);
  }
  fieldMarqueeStates.delete(el);
  try{ el.scrollLeft = 0; }catch(e){}
}

function startFieldMarquee(el){
  if(!(el instanceof HTMLInputElement) || !isMarqueeInput(el)) return;
  if(document.activeElement === el) return;
  if(!String(el.value || "").trim()) return;
  const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
  if(maxScroll < 6) return;
  stopFieldMarquee(el);
  const state = {
    dir: 1,
    pauseUntil: performance.now() + 650,
    speedPxPerSec: 34,
    rafId: 0
  };
  const step = (ts)=>{
    if(!document.body.contains(el)){
      stopFieldMarquee(el);
      return;
    }
    if(document.activeElement === el){
      stopFieldMarquee(el);
      return;
    }
    const currentMax = Math.max(0, el.scrollWidth - el.clientWidth);
    if(currentMax < 6){
      stopFieldMarquee(el);
      return;
    }
    if(ts < state.pauseUntil){
      state.rafId = requestAnimationFrame(step);
      return;
    }
    const stepPx = state.speedPxPerSec / 60;
    let next = el.scrollLeft + state.dir * stepPx;
    if(next >= currentMax){
      next = currentMax;
      state.dir = -1;
      state.pauseUntil = ts + 900;
    }else if(next <= 0){
      next = 0;
      state.dir = 1;
      state.pauseUntil = ts + 700;
    }
    el.scrollLeft = next;
    state.rafId = requestAnimationFrame(step);
  };
  fieldMarqueeStates.set(el, state);
  state.rafId = requestAnimationFrame(step);
}

function updateFieldOverflowUX(el){
  if(!(el instanceof HTMLElement)) return;
  const overflow = fieldTextOverflows(el);
  if(overflow){
    const full = getFieldOverflowText(el);
    if(full) el.setAttribute("title", full);
  }else{
    el.removeAttribute("title");
  }
  if(el instanceof HTMLInputElement && isMarqueeInput(el)){
    if(overflow && String(el.value || "").trim() && document.activeElement !== el){
      startFieldMarquee(el);
    }else{
      stopFieldMarquee(el);
    }
  }
}

function refreshFieldOverflowUX(root = document){
  if(!root || !root.querySelectorAll) return;
  root.querySelectorAll("input, select").forEach(el=> updateFieldOverflowUX(el));
}

function initFieldOverflowUX(){
  const isTarget = (el)=> el instanceof HTMLInputElement || el instanceof HTMLSelectElement;
  document.addEventListener("focusin", (event)=>{
    const el = event.target;
    if(isTarget(el)) stopFieldMarquee(el);
  });
  document.addEventListener("focusout", (event)=>{
    const el = event.target;
    if(isTarget(el)) updateFieldOverflowUX(el);
  });
  document.addEventListener("input", (event)=>{
    const el = event.target;
    if(isTarget(el)) updateFieldOverflowUX(el);
  });
  document.addEventListener("change", (event)=>{
    const el = event.target;
    if(isTarget(el)) updateFieldOverflowUX(el);
  });
  window.addEventListener("resize", ()=>{
    refreshFieldOverflowUX(document);
  });
  refreshFieldOverflowUX(document);
}

function animateOpenCloseHeight(element, expand){
  if(!element) return;
  if(prefersReducedMotion()){
    if(element.tagName && element.tagName.toLowerCase() === "details"){
      element.open = !!expand;
    }
    return;
  }
  const startHeight = element.offsetHeight;
  element.style.height = startHeight + "px";
  element.style.overflow = "hidden";
  element.classList.add("is-collapsing");
  if(element.tagName && element.tagName.toLowerCase() === "details"){
    element.open = !!expand;
  }
  const endHeight = element.scrollHeight;
  requestAnimationFrame(()=>{
    element.style.height = endHeight + "px";
  });
  const cleanup = ()=>{
    element.classList.remove("is-collapsing");
    element.style.height = "";
    element.style.overflow = "";
  };
  const onEnd = (event)=>{
    if(event && event.target !== element) return;
    element.removeEventListener("transitionend", onEnd);
    cleanup();
  };
  element.addEventListener("transitionend", onEnd);
  setTimeout(()=>{
    element.removeEventListener("transitionend", onEnd);
    cleanup();
  }, 320);
}

function initDetailsAnimation(){
  document.querySelectorAll("details").forEach(details=>{
    if(details.dataset.animReady === "1") return;
    details.dataset.animReady = "1";
    const summary = details.querySelector("summary");
    if(!summary) return;
    details.setAttribute("aria-expanded", details.open ? "true" : "false");
    summary.addEventListener("click", (event)=>{
      if(prefersReducedMotion()) return;
      event.preventDefault();
      const willOpen = !details.open;
      animateOpenCloseHeight(details, willOpen);
      details.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    details.addEventListener("toggle", ()=>{
      details.setAttribute("aria-expanded", details.open ? "true" : "false");
    });
  });
}

function initCustomCollapsibleAnimation(){
  document.querySelectorAll("[data-collapsible]").forEach(root=>{
    if(root.dataset.animReady === "1") return;
    const toggle = root.querySelector("[data-collapsible-toggle]");
    const body = root.querySelector("[data-collapsible-body]");
    if(!toggle || !body) return;
    root.dataset.animReady = "1";
    const expandedByDefault = root.getAttribute("data-collapsible") !== "closed";
    body.hidden = !expandedByDefault;
    toggle.setAttribute("aria-expanded", expandedByDefault ? "true" : "false");
    toggle.addEventListener("click", ()=>{
      const willExpand = body.hidden;
      if(prefersReducedMotion()){
        body.hidden = !willExpand;
        toggle.setAttribute("aria-expanded", willExpand ? "true" : "false");
        return;
      }
      const startHeight = root.offsetHeight;
      root.style.height = startHeight + "px";
      root.style.overflow = "hidden";
      root.classList.add("is-collapsing");
      body.hidden = !willExpand;
      toggle.setAttribute("aria-expanded", willExpand ? "true" : "false");
      const endHeight = root.scrollHeight;
      requestAnimationFrame(()=>{ root.style.height = endHeight + "px"; });
      const cleanup = ()=>{
        root.classList.remove("is-collapsing");
        root.style.height = "";
        root.style.overflow = "";
      };
      const onEnd = (event)=>{
        if(event && event.target !== root) return;
        root.removeEventListener("transitionend", onEnd);
        cleanup();
      };
      root.addEventListener("transitionend", onEnd);
      setTimeout(()=>{
        root.removeEventListener("transitionend", onEnd);
        cleanup();
      }, 320);
    });
  });
}

function bindStickyResultsOffset(screenSelector, resultsEl){
  if(!resultsEl) return;
  const controls = document.querySelector(`${screenSelector} .search-controls`);
  if(!controls) return;
  const setOffset = ()=>{
    const h = controls.offsetHeight || 0;
    resultsEl.style.setProperty('--search-controls-offset', h + 'px');
  };
  setOffset();
  window.addEventListener('resize', setOffset);
  if(typeof ResizeObserver === "function"){
    const observer = new ResizeObserver(()=> setOffset());
    observer.observe(controls);
  }
}

const mainSearchState = {
  debounceTimer: null,
  requestSeq: 0,
  anyWarmupPromise: null,
  pharmacologyWarmupPromise: null,
  smartAiTimer: null,
  smartAiQuery: "",
  smartAiCache: new Map(),
  smartAiInFlight: new Map()
};

function getSearchGroupDefinition(groupKey){
  return SEARCH_GROUP_DEFINITIONS.find(g => g.key === groupKey) || null;
}

function getSearchDatasetKeysForSelection(groupKey){
  if(groupKey === "all") return ALL_SEARCH_DATASET_KEYS.slice();
  const def = getSearchGroupDefinition(groupKey);
  return def ? def.datasets.slice() : [];
}

const mainSearchService = createSearchService({
  maxResults: SEARCH_MAX_RESULTS,
  languageFieldEquivalents: LANGUAGE_FIELD_EQUIVALENTS,
  userSearchFields: USER_LC_SEARCH_FIELDS,
  normalizeSearchText,
  getLoadedRows: ()=>medicalDataRepository.getLoadedSearchRows(),
  isRowInSelection: (row, selectedGroup)=>medicalDataRepository.isRowInSearchSelection(row, selectedGroup),
  getLocalTerms,
  ensureUserSearchLowercaseCache,
  matchAnyHeader,
  searchPharmacology
});

function collectMainSearchResults(query, selectedGroup, langField, userField){
  return mainSearchService.collectMainSearchResults(query, selectedGroup, langField, userField);
}


function renderAnatomyStructureSearchResult(item){
  const r=item?.record || {};
  const en=getStructureTerm(r,'en') || getStructureTerm(r,'la') || r.id || 'Anatomy structure';
  const la=getStructureTerm(r,'la');
  const meta=[humanizeClinicalCategory(r.type), ...arrayValue(r.region).map(humanizeClinicalCategory)].filter(Boolean).join(' · ');
  const matched=(item.matchedFields||[]).join(', ');
  return `<div class="result-head"><span class="result-badge term">Anatomy v2</span><span class="small muted">${escapeHTML(meta)}</span></div><strong>${escapeHTML(en)}</strong>${la && la!==en ? `<div class="small" style="margin-top:4px"><em>${escapeHTML(la)}</em></div>`:''}<div class="small muted" style="margin-top:7px">${escapeHTML((r.key_features||[]).slice(0,2).join(' · '))}</div>${matched?`<div class="small muted" style="margin-top:6px">Matched: ${escapeHTML(matched)}</div>`:''}<div class="small anatomy-search-review">${escapeHTML(tOr('anatomy_seed_review','Seed anatomy record – review recommended'))}</div>`;
}

function renderClinicalCorrelationGlobalResult(item){
  const f=formatClinicalCorrelationAnswer(item);
  if(!f) return '';
  return `<div class="result-head"><span class="result-badge drug">Clinical correlation</span><span class="small muted">${escapeHTML(humanizeClinicalCategory(f.category))}</span></div><strong>${escapeHTML(f.title)}</strong><div class="muted" style="margin-top:6px">${escapeHTML(f.answer||'')}</div><div class="small" style="margin-top:7px">${escapeHTML(tOr('clinical_seed_review','Seed record – review recommended'))}</div>`;
}

function renderMainSearchResults(resultsDiv, results, langField, userField, opts = {}){
  const isLoadingMore = !!opts.isLoadingMore;
  const wasTruncated = !!opts.wasTruncated;
  if(results.length === 0){
    const loadingLine = isLoadingMore ? `<div class="small muted" style="margin-top:6px">${escapeHTML(tOr("loading_more_sources", "Loading more sources..."))}</div>` : "";
    resultsDiv.innerHTML = `${escapeHTML(t('No matching results found.') || 'No matching results found.')}${loadingLine}`;
    return;
  }
  const cards = results.map(item => {
    if(item.kind === "base"){
      return `<div class="result">${renderBaseResult(item.row, langField)}</div>`;
    }
    if(item.kind === "pharmacology"){
      return `<div class="result">${renderPharmacologyResult(item)}</div>`;
    }
    if(item.kind === "anatomy_structure"){
      return `<div class="result">${renderAnatomyStructureSearchResult(item)}</div>`;
    }
    if(item.kind === "clinical_correlation"){
      return `<div class="result">${renderClinicalCorrelationGlobalResult(item)}</div>`;
    }
    const row = item.row || {};
    const head = (row[userField]||row.latin||row.english||"").trim();
    const def = (row.notes||"").trim();
    return `<div class="result"><div class="result-head"><span class="result-badge term">Term</span></div><strong>${escapeHTML(head)}</strong>${def?`<div class="muted" style="margin-top:6px">${escapeHTML(def)}</div>`:""}
      <div class="kv">
        <div class="k">Latin</div><div class="v">${escapeHTML(row.latin||"")}</div>
        <div class="k">English</div><div class="v">${escapeHTML(row.english||"")}</div>
        <div class="k">German</div><div class="v">${escapeHTML(row.german||"")}</div>
        <div class="k">Slovak</div><div class="v">${escapeHTML(row.slovak||"")}</div>
      </div></div>`;
  }).join("");
  const meta = [
    wasTruncated ? `<div class="small muted" style="margin-top:6px">${escapeHTML(`Showing first ${SEARCH_MAX_RESULTS} results`)}</div>` : "",
    isLoadingMore ? `<div class="small muted" style="margin-top:6px">${escapeHTML(tOr("loading_more_sources", "Loading more sources..."))}</div>` : ""
  ].filter(Boolean).join("");
  resultsDiv.innerHTML = `${cards}${meta}`;
}

function scheduleAnySearchWarmup(runAfterLoad){
  if(mainSearchState.anyWarmupPromise || areAllSearchGroupsLoaded()) return;
  // "Any" mode progressively expands sources in the background to avoid blocking input.
  mainSearchState.anyWarmupPromise = (async ()=>{
    for(const group of SEARCH_GROUP_DEFINITIONS){
      if(isSearchGroupLoaded(group.key)) continue;
      await ensureMedicalDatasetsLoaded(group.datasets);
      if(typeof runAfterLoad === "function"){
        await runAfterLoad();
      }
    }
  })().finally(()=>{
    mainSearchState.anyWarmupPromise = null;
  });
}

function schedulePharmacologyWarmup(runAfterLoad){
  if(mainSearchState.pharmacologyWarmupPromise || pharmacologyState.loaded || pharmacologyState.failed) return;
  mainSearchState.pharmacologyWarmupPromise = ensurePharmacologyIndexLoaded()
    .then(async ()=>{
      if(typeof runAfterLoad === "function"){
        await runAfterLoad();
      }
    })
    .finally(()=>{
      mainSearchState.pharmacologyWarmupPromise = null;
    });
}


function getSmartAnswerContainer(){
  return document.getElementById('search-smart-answer');
}

function clearSmartSearchAnswer(){
  clearTimeout(mainSearchState.smartAiTimer);
  mainSearchState.smartAiTimer = null;
  mainSearchState.smartAiQuery = '';
  const container = getSmartAnswerContainer();
  if(container){
    container.innerHTML = '';
    container.classList.add('hidden');
    container.classList.remove('is-loading');
  }
}

function renderSmartSearchAnswer(answer, rawQuery){
  const container = getSmartAnswerContainer();
  if(!container || !answer) return;
  const isAi = answer.source === 'ai';
  const items = Array.isArray(answer.items) ? answer.items.filter(item=>item && item.label).slice(0,40) : [];
  const confidenceValue = Math.round(Math.max(0, Math.min(1, Number(answer.confidence || 0))) * 100);
  const title = String(answer.title || rawQuery || tOr('smart_search_answer','Answer')).trim();
  const internalCopy = `${tOr('smart_search_local_found','Found')} ${items.length} ${tOr('smart_search_matching_records','matching records in local medical data')}.`;
  const answerText = String(isAi ? (answer.answer || '') : ((answer.reason && answer.reason !== 'movement_function' && answer.reason !== 'structure_type_region' && answer.reason !== 'pharmacology_class' && answer.reason !== 'generation_encoded_in_dataset') ? (answer.answer || internalCopy) : internalCopy)).trim();
  const quota = answer.quota && answer.quota.daily ? answer.quota.daily : null;
  const badge = isAi ? tOr('smart_search_ai_assisted','AI-assisted') : tOr('smart_search_local_answer','Local answer');
  const grounding = isAi
    ? (answer.groundedInContext ? tOr('smart_search_grounded','Uses local records') : tOr('smart_search_ai_knowledge','AI medical knowledge'))
    : tOr('smart_search_no_ai_used','No AI call used');
  container.innerHTML = `
    <article class="smart-answer-card ${isAi ? 'is-ai' : 'is-local'}">
      <div class="smart-answer-head">
        <div>
          <div class="smart-answer-kicker">${escapeHTML(tOr('smart_search_direct_answer','Direct answer'))}</div>
          <h3>${escapeHTML(title)}</h3>
        </div>
        <div class="smart-answer-badges">
          <span>${escapeHTML(badge)}</span>
          ${confidenceValue ? `<span>${escapeHTML(tOr('confidence','Confidence'))}: ${confidenceValue}%</span>` : ''}
        </div>
      </div>
      ${answerText ? `<p class="smart-answer-copy">${escapeHTML(answerText)}</p>` : ''}
      ${items.length ? `<ul class="smart-answer-list">${items.map(item=>`<li><strong>${escapeHTML(item.label)}</strong>${item.detail ? `<span>${escapeHTML(item.detail)}</span>` : ''}</li>`).join('')}</ul>` : ''}
      <div class="smart-answer-footer">
        <span>${escapeHTML(grounding)}</span>
        ${quota ? `<span>${escapeHTML(tOr('smart_search_ai_usage','AI use today'))}: ${Number(quota.used||0)}/${Number(quota.limit||0)}</span>` : ''}
      </div>
      ${answer.note ? `<div class="smart-answer-note">${escapeHTML(answer.note)}</div>` : ''}
    </article>`;
  container.classList.remove('hidden','is-loading');
}

function renderSmartSearchLoading(rawQuery){
  const container = getSmartAnswerContainer();
  if(!container) return;
  container.classList.remove('hidden');
  container.classList.add('is-loading');
  container.innerHTML = `<div class="smart-answer-loading"><span class="smart-answer-spinner" aria-hidden="true"></span><span>${escapeHTML(tOr('smart_search_ai_checking','Local certainty is low. Checking with AI…'))}</span></div>`;
  mainSearchState.smartAiQuery = rawQuery;
}


function findBestLoadedMedicalRow(subject, selectedGroup = 'all'){
  const q = normalizeSearchText(subject);
  if(!q) return null;
  const rows = medicalDataRepository.getLoadedSearchRows().filter(row=>medicalDataRepository.isRowInSearchSelection(row, selectedGroup));
  let best = null;
  for(const row of rows){
    const candidates = [
      row.english_term, row.english_translation, row.english, row.analyte, row.process_name_en,
      row.latin_term, row.latin_translation, row.abbreviation, row.full_form
    ].map(value=>String(value || '').trim()).filter(Boolean);
    let score = 0;
    candidates.forEach(value=>{
      const n=normalizeSearchText(value);
      if(n===q) score=Math.max(score,100);
      else if(n.startsWith(q)) score=Math.max(score,85);
      else if(n.includes(q) || q.includes(n)) score=Math.max(score,72);
    });
    if(score && (!best || score > best.score)) best={row,score};
  }
  return best;
}

function resolveGenericDatasetQuestion(rawQuery, selectedGroup){
  const raw = String(rawQuery || '').trim();
  let match = raw.match(/(?:what\s+is|how\s+do\s+you\s+say|translate)\s+(.+?)\s+(?:in|to)\s+(latin|german|slovak|english)\s*\??$/i);
  if(match){
    const subject=match[1].replace(/^(the|a|an)\s+/i,'').trim();
    const language=match[2].toLowerCase();
    const best=findBestLoadedMedicalRow(subject, selectedGroup);
    if(best && best.score>=72){
      const fields={
        latin:['latin_translation','latin_term','latin'],
        german:['german_translation','german_term','german'],
        slovak:['slovak_translation','slovak_term','slovak'],
        english:['english_translation','english_term','english','analyte','process_name_en']
      }[language] || [];
      const value=fields.map(field=>String(best.row?.[field] || '').trim()).find(Boolean);
      if(value) return { source:'internal',domain:String(best.row.__group||best.row.__dataset||'terminology'),title:raw,answer:value,items:[{label:value,detail:subject}],confidence:0.96,reason:'translation' };
    }
  }

  match = raw.match(/(?:what\s+is\s+)?(?:the\s+)?(?:normal|reference)\s+(?:range|value)\s+(?:of|for)\s+(.+?)\s*\??$/i);
  if(match){
    const subject=match[1].trim();
    const best=findBestLoadedMedicalRow(subject, selectedGroup === 'all' ? 'lab_parameters' : selectedGroup);
    if(best && best.row?.__dataset === 'lab_parameters' && best.row.normal_range){
      const label=String(best.row.english_term || best.row.analyte || subject);
      const value=[best.row.normal_range,best.row.units].filter(Boolean).join(' ');
      return { source:'internal',domain:'lab_parameters',title:label,answer:value,items:[{label,value,detail:String(best.row.sample_type || '')}],confidence:0.98,reason:'lab_range' };
    }
  }

  match = raw.match(/^what\s+is\s+(?:a\s+|an\s+|the\s+)?(.+?)\s*\??$/i);
  if(match){
    const subject=match[1].trim();
    const best=findBestLoadedMedicalRow(subject, selectedGroup);
    if(best && best.score>=85){
      const definition=String(best.row.definition_short || best.row.definition || best.row.physiological_role || best.row.notes || '').trim();
      if(definition) return { source:'internal',domain:String(best.row.__group||best.row.__dataset||'terminology'),title:String(best.row.english_term || best.row.process_name_en || subject),answer:definition,items:[],confidence:0.9,reason:'definition' };
    }
  }

  match = raw.match(/^what\s+does\s+([a-z0-9+\-]+)\s+stand\s+for\s*\??$/i);
  if(match){
    const best=findBestLoadedMedicalRow(match[1], selectedGroup);
    if(best && best.score>=85){
      const expanded=String(best.row.full_form || best.row.english_term || best.row.analyte || best.row.english_translation || '').trim();
      if(expanded) return { source:'internal',domain:String(best.row.__group||best.row.__dataset||'terminology'),title:match[1].toUpperCase(),answer:expanded,items:[{label:expanded,detail:''}],confidence:0.94,reason:'abbreviation' };
    }
  }
  return null;
}

function resolveInternalSmartSearch(rawQuery, selectedGroup){
  const allowAnatomy = selectedGroup === 'all' || selectedGroup === 'anatomy';
  const allowPharmacology = selectedGroup === 'all' || selectedGroup === 'pharmacology';

  if(allowAnatomy){
    const muscleAnswer = resolveMuscleActionQuestion(rawQuery, muscleTerms);
    if(muscleAnswer && muscleAnswer.confidence >= 0.82) return muscleAnswer;

    const clinicalMatches = clinicalCorrelationLoadState.loaded
      ? searchClinicalCorrelations(rawQuery, clinicalCorrelationIndex, clinicalCorrelationSynonyms, { minScore:45, directAnswerScore:75, ambiguousDelta:8, maxResults:6 })
      : [];
    const clinicalTop = clinicalMatches[0];
    if(clinicalTop && clinicalTop.directAnswerAllowed && !clinicalTop.ambiguous && Number(clinicalTop.score || 0) >= 75){
      const formatted = formatClinicalCorrelationAnswer(clinicalTop);
      if(formatted){
        return {
          source:'internal',
          domain:'clinical_correlation',
          title:formatted.title,
          answer:formatted.answer,
          items:[],
          confidence:Math.min(1, Number(clinicalTop.score || 0) / 100),
          reason:'clinical_correlation'
        };
      }
    }

    const anatomyAnswer = resolveAnatomyCollectionQuestion(
      rawQuery,
      anatomyStructureIndex?.rows || [],
      muscleTerms,
      record=>getStructureTerm(record,'en') || getStructureTerm(record,'la') || record?.id || ''
    );
    if(anatomyAnswer && anatomyAnswer.confidence >= 0.82) return anatomyAnswer;
  }

  if(allowPharmacology && pharmacologyState.loaded){
    const pharmacologyAnswer = resolvePharmacologyListQuestion(rawQuery, searchPharmacology);
    if(pharmacologyAnswer && pharmacologyAnswer.confidence >= 0.82) return pharmacologyAnswer;
  }
  const genericAnswer = resolveGenericDatasetQuestion(rawQuery, selectedGroup);
  if(genericAnswer && genericAnswer.confidence >= 0.82) return genericAnswer;
  return null;
}

function smartContextFromResult(item){
  if(!item) return null;
  if(item.kind === 'pharmacology'){
    const r = item.row || {};
    const name = r?.names?.english?.source_value || r?.names?.english?.normalized || r?.id || '';
    const classes = arrayValue(r?.pharmacology?.therapeutic_class).join('; ');
    const mechanism = arrayValue(r?.pharmacology?.mechanisms_of_action).slice(0,2).map(x=>x?.description || x).filter(Boolean).join('; ');
    return { kind:'pharmacology', label:String(name), detail:[classes, mechanism, r?.atc?.primary_code].filter(Boolean).join(' | ') };
  }
  if(item.kind === 'anatomy_structure'){
    const r = item.record || {};
    return {
      kind:'anatomy',
      label:getStructureTerm(r,'en') || getStructureTerm(r,'la') || r.id || '',
      detail:[r.type, arrayValue(r.region).join(', '), arrayValue(r.system).join(', '), arrayValue(r.key_features).slice(0,3).join('; ')].filter(Boolean).join(' | ')
    };
  }
  if(item.kind === 'clinical_correlation'){
    const formatted = formatClinicalCorrelationAnswer(item);
    return formatted ? { kind:'clinical_correlation', label:formatted.title, detail:formatted.answer || '' } : null;
  }
  if(item.kind === 'base'){
    const r = item.row || {};
    const headers = arrayValue(r.__headers).filter(h=>h && !String(h).startsWith('__')).slice(0,12);
    const label = r.english_translation || r.english || r.latin_translation || r.latin || r.abbreviation || r.__datasetLabel || '';
    const detail = headers.map(h=>{
      const value=String(r[h] ?? '').trim();
      return value ? `${h}: ${value.slice(0,220)}` : '';
    }).filter(Boolean).join(' | ');
    return { kind:String(r.__dataset || 'terminology'), label:String(label), detail };
  }
  return null;
}

function buildSmartSearchContext(rawQuery, mergedResults){
  const context = mergedResults.slice(0,22).map(smartContextFromResult).filter(Boolean);
  if(pharmacologyState.loaded){
    const relaxed = buildRelaxedPharmacologyQuery(rawQuery);
    if(relaxed && relaxed !== normalizeSearchText(rawQuery)){
      const relaxedHits = searchPharmacology(relaxed).slice(0,35);
      if(relaxedHits.length){
        context.push({
          kind:'pharmacology_candidate_pool',
          label:`Candidate drugs for: ${relaxed}`,
          detail:relaxedHits.map(item=>item.row?.names?.english?.source_value || item.row?.names?.english?.normalized || item.row?.id).filter(Boolean).join(', ')
        });
      }
    }
  }
  return context.slice(0,40);
}

function scheduleAiSmartSearch(rawQuery, selectedGroup, mergedResults, requestId){
  clearTimeout(mainSearchState.smartAiTimer);
  const normalized = normalizeSearchText(rawQuery);
  const cacheKey = `${String(state.language || 'English')}|${String(selectedGroup || 'all')}|${normalized}`;
  const cached = mainSearchState.smartAiCache.get(cacheKey);
  if(cached){
    renderSmartSearchAnswer(cached, rawQuery);
    return;
  }
  mainSearchState.smartAiTimer = setTimeout(async ()=>{
    const liveInput = document.getElementById('search-input');
    if(!liveInput || normalizeSearchText(liveInput.value) !== normalized) return;
    if(requestId !== mainSearchState.requestSeq) return;
    renderSmartSearchLoading(rawQuery);
    let promise = mainSearchState.smartAiInFlight.get(cacheKey);
    if(!promise){
      promise = answerSearchQuestion(rawQuery, buildSmartSearchContext(rawQuery, mergedResults), state.language || 'english', selectedGroup)
        .finally(()=>mainSearchState.smartAiInFlight.delete(cacheKey));
      mainSearchState.smartAiInFlight.set(cacheKey, promise);
    }
    try{
      const response = await promise;
      if(requestId !== mainSearchState.requestSeq) return;
      const live = document.getElementById('search-input');
      if(!live || normalizeSearchText(live.value) !== normalized) return;
      const answer = {
        source:'ai',
        title:rawQuery,
        answer:response.answer || '',
        items:response.items || [],
        confidence:Number(response.confidence || 0),
        domain:response.domain || '',
        groundedInContext:Boolean(response.groundedInContext),
        note:response.note || '',
        quota:response.quota || null
      };
      mainSearchState.smartAiCache.set(cacheKey, answer);
      if(mainSearchState.smartAiCache.size > 40){
        const first = mainSearchState.smartAiCache.keys().next().value;
        mainSearchState.smartAiCache.delete(first);
      }
      renderSmartSearchAnswer(answer, rawQuery);
    }catch(error){
      const container = getSmartAnswerContainer();
      if(!container) return;
      const quotaExceeded = Number(error?.details?.status || 0) === 429 || error?.details?.payload?.code === 'AI_QUOTA_EXCEEDED';
      container.classList.remove('hidden','is-loading');
      container.innerHTML = `<div class="smart-answer-status ${quotaExceeded ? 'is-limit' : ''}">${escapeHTML(quotaExceeded
        ? tOr('smart_search_limit_reached','AI assistance limit reached. Local search remains available.')
        : tOr('smart_search_ai_unavailable','AI assistance is unavailable. Local search results are still shown.'))}</div>`;
    }
  }, 900);
}

async function runMainSearchNow(){
  const searchInput = document.getElementById('search-input');
  const resultsDiv = document.getElementById('search-results');
  const datasetSelect = document.getElementById('search-dataset');
  if(!searchInput || !resultsDiv) return;

  const requestId = ++mainSearchState.requestSeq;
  const rawQuery = searchInput.value.trim();
  const q = rawQuery.toLowerCase();
  const selectedGroup = datasetSelect ? datasetSelect.value : "all";
  resultsDiv.innerHTML = "";
  if(q.length < SEARCH_MIN_QUERY_LEN){ clearSmartSearchAnswer(); return; }

  if((selectedGroup === "all" || selectedGroup === "pharmacology") && !pharmacologyState.loaded && !pharmacologyState.failed){
    if(selectedGroup === "pharmacology"){
      resultsDiv.textContent = tOr("loading", "Loading...");
      await ensurePharmacologyIndexLoaded();
      if(requestId !== mainSearchState.requestSeq) return;
    } else {
      schedulePharmacologyWarmup(async ()=>{
        const liveInput = document.getElementById('search-input');
        if(!liveInput) return;
        if(liveInput.value.trim().length >= SEARCH_MIN_QUERY_LEN){
          await runMainSearchNow();
        }
      });
    }
  }

  if(selectedGroup !== "all" && !isSearchGroupLoaded(selectedGroup)){
    resultsDiv.textContent = tOr("loading", "Loading...");
    await ensureMedicalDatasetsLoaded(getSearchDatasetKeysForSelection(selectedGroup));
    if(requestId !== mainSearchState.requestSeq) return;
  }

  const langField = getBaseSearchField();
  const userField = getUserSearchField();
  const baseSearch = collectMainSearchResults(q, selectedGroup, langField, userField);
  let mergedResults = baseSearch.results.slice();
  let truncated = baseSearch.truncated;
  if(selectedGroup === "all" || selectedGroup === "anatomy"){
    try{
      await Promise.all([ensureAnatomyTermsLoaded(), ensureMusclesLoaded(), ensureClinicalCorrelationsLoaded()]);
      if(requestId !== mainSearchState.requestSeq) return;
      const anatomyHits = searchAnatomyStructures(q, anatomyStructureIndex, { maxResults: 20 }).map(hit=>({ kind:"anatomy_structure", ...hit }));
      const clinicalHits = clinicalCorrelationService.searchLoaded(q, { minScore:45, maxResults:10 }).map(hit=>({ kind:"clinical_correlation", ...hit }));
      mergedResults.push(...anatomyHits, ...clinicalHits);
      mergedResults.sort((a,b)=> Number(b.score||0)-Number(a.score||0));
      if(mergedResults.length > SEARCH_MAX_RESULTS){ truncated = true; mergedResults = mergedResults.slice(0, SEARCH_MAX_RESULTS); }
    }catch(error){
      console.warn('Anatomy v2 global search enrichment failed:', error?.message || error);
    }
  }
  const loadingMore = selectedGroup === "all" && (!areAllSearchGroupsLoaded() || (!pharmacologyState.loaded && !pharmacologyState.failed));
  renderMainSearchResults(resultsDiv, mergedResults, langField, userField, {
    isLoadingMore: loadingMore,
    wasTruncated: truncated
  });

  if(looksLikeSmartQuestion(rawQuery)){
    const internalAnswer = resolveInternalSmartSearch(rawQuery, selectedGroup);
    if(internalAnswer){
      clearTimeout(mainSearchState.smartAiTimer);
      renderSmartSearchAnswer(internalAnswer, rawQuery);
    }else if(!loadingMore){
      scheduleAiSmartSearch(rawQuery, selectedGroup, mergedResults, requestId);
    }else{
      clearSmartSearchAnswer();
    }
  }else{
    clearSmartSearchAnswer();
  }

  if(selectedGroup === "all" && loadingMore){
    scheduleAnySearchWarmup(async ()=>{
      const liveInput = document.getElementById('search-input');
      if(!liveInput) return;
      const liveQuery = liveInput.value.trim();
      if(liveQuery.length >= SEARCH_MIN_QUERY_LEN){
        await runMainSearchNow();
      }
    });
    schedulePharmacologyWarmup(async ()=>{
      const liveInput = document.getElementById('search-input');
      if(!liveInput) return;
      const liveQuery = liveInput.value.trim();
      if(liveQuery.length >= SEARCH_MIN_QUERY_LEN){
        await runMainSearchNow();
      }
    });
  }
}

function debounceMainSearch(){
  clearTimeout(mainSearchState.debounceTimer);
  mainSearchState.debounceTimer = setTimeout(()=>{
    runMainSearchNow();
  }, SEARCH_DEBOUNCE_MS);
}

function populateSearchDatasetSelect(){
  const datasetSelect = document.getElementById('search-dataset');
  if(!datasetSelect) return;
  const previous = datasetSelect.value || "all";
  const options = [
    `<option value="all">${escapeHTML(tOr("any", "Any"))}</option>`,
    ...SEARCH_GROUP_DEFINITIONS.map(group => `<option value="${escapeHTML(group.key)}">${escapeHTML(group.label)}</option>`)
  ];
  datasetSelect.innerHTML = options.join("");
  if([...datasetSelect.options].some(option => option.value === previous)){
    datasetSelect.value = previous;
  }
}
/* === NEW: auth UI (cog always visible + header user) === */
function updateAuthUI(){
  const cog = document.getElementById('settings-toggle');
  const headerLoginBtn = document.getElementById('header-login-google');
  const headerAccount = document.getElementById('header-account');
  const headerAccountName = document.getElementById('header-account-name');
  const menuGoogleBtn = document.getElementById('btn-google-drive');
  const menuGuestBtn = document.getElementById('continue-guest');
  const menuContinueBtn = document.getElementById('continue-auth');
  const menuAuthStatus = document.getElementById('google-auth-status');

  const loggedIn = !!state.currentUser;
  const userLabel = String(state.currentUser || state.currentUserEmail || tOr("auth_google_user", "Google user"));
  if(loggedIn){
    if(cog) cog.classList.remove('hidden');
    if(headerLoginBtn) headerLoginBtn.classList.add('hidden');
    if(headerAccount) headerAccount.classList.remove('hidden');
    if(headerAccountName) headerAccountName.textContent = userLabel;
    if(menuGoogleBtn) menuGoogleBtn.classList.add('hidden');
    if(menuGuestBtn) menuGuestBtn.classList.add('hidden');
    if(menuContinueBtn) menuContinueBtn.classList.remove('hidden');
    if(menuAuthStatus) menuAuthStatus.textContent = "";
  } else {
    if(cog) cog.classList.remove('hidden');
    if(headerAccount) headerAccount.classList.add('hidden');
    if(headerAccountName) headerAccountName.textContent = "-";
    if(headerLoginBtn) headerLoginBtn.classList.remove('hidden');
    if(menuGoogleBtn) menuGoogleBtn.classList.remove('hidden');
    if(menuGuestBtn) menuGuestBtn.classList.remove('hidden');
    if(menuContinueBtn) menuContinueBtn.classList.add('hidden');
    if(menuAuthStatus) menuAuthStatus.textContent = "";
    if(headerAccountName) headerAccountName.textContent = "-";
    if(settingsDialogController) settingsDialogController.close();
  }
  refreshStorageSyncUI();
  updateHeaderNavUI();
}

async function logoutToLogin(){
  await signOutGoogleDrive();
  updateAuthUI();
  navStack = [];
  showScreen('screen-menu', { skipNavStack: true });
}

function initialScreenForSection(section){
  return getScreenForRoute(section);
}

async function prepareScreenAfterNavigation(screenId){
  const id = String(screenId || "");
  if(id === "screen-anamnesis"){
    await ensureAnamnesisDictionaryLoaded();
    await ensureAnamnesisRegistryReady();
    showAnamnesisPatientListView({ focus: false });
    updateAnamnesisRegistryOverview();
    return;
  }
  if(id === "screen-search"){
    const ds = document.getElementById('search-dataset');
    if(ds && ds.value === "all") scheduleAnySearchWarmup(async ()=>{});
    else ensureMedicalDatasetsLoaded(getSearchDatasetKeysForSelection(ds ? ds.value : "all"));
    debounceMainSearch();
    return;
  }
  if(id === "screen-lab-parameters"){
    await ensureMedicalDatasetsLoaded([LAB_DATASET_KEY]);
    refreshLabParametersUI();
    return;
  }
  if(id === "screen-pharmacology"){
    await getPharmacologyUi()?.refreshFromUrl();
    return;
  }
  if(id === "screen-latin-terminology"){
    await ensureMedicalDatasetsLoaded([LATIN_DATASET_KEY]);
    refreshLatinTerminologyUI();
    return;
  }
  if(id === "screen-courses"){
    await ensureLatinCourseLoaded();
    showLatinCourseCatalog();
    return;
  }
  if(id === "screen-muscle-training"){
    await ensureAnatomyWorkspaceDatasetLoaded();
    refreshMuscleTrainingUI();
    return;
  }
  if(id === "screen-quiz"){
    await ensureFlashcardsV2DataLoaded();
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
    renderStudyOverview();
    return;
  }
  if(id === "screen-biophysics-tf"){
    await ensureBiophysicsTfLoaded();
    startBiophysicsTfSession();
    return;
  }
  if(id === "screen-entry"){
    renderEntryHistory();
    renderAttachmentsList();
    return;
  }
  if(id === "screen-flashcards"){
    await ensureFlashcardsV2DataLoaded();
    refreshFlashcardsBuilderUI();
    renderFlashcardsPlayer();
    renderStudyOverview();
  }
}

async function init(){
  // Optional: refresh base CSV cache (static assets in this build)
  try{ await refreshBaseFilesCache(); }catch(e){ console.warn('Base CSV refresh skipped:', e); }
  applyTheme(localStorage.getItem(APP_THEME_KEY) || "light", { persist: false });
  initAnamnesisPreferences();
  initAnamnesisMobileToolbar();
  syncLayoutMetrics();
  syncTextSizeForViewport({ force: true });
  window.addEventListener("resize", syncLayoutMetrics);
  window.addEventListener("orientationchange", syncLayoutMetrics);
  window.addEventListener("resize", ()=> syncTextSizeForViewport());
  window.addEventListener("orientationchange", ()=> syncTextSizeForViewport());
  window.addEventListener("resize", applyAnamnesisLayoutMode);
  window.addEventListener("orientationchange", applyAnamnesisLayoutMode);
  try{
    await appStorage.init();
    await migrateLegacyFlashcardData();
  }catch(e){
    console.warn("Flashcard storage init failed, flashcards may be limited:", e);
  }
  await loadTranslations();

  // Apply language instantly (no reload needed)
  await setLanguage(state.language);
  initScreenStates();
  initButtonRipples();
  initFieldOverflowUX();
  initDetailsAnimation();
  initCustomCollapsibleAnimation();
  await initAttachmentsFeature();
  const entryCategorySelect = document.getElementById("entry-category");
  const entrySourceSelect = document.getElementById("entry-source");
  if(entryCategorySelect){
    entryCategorySelect.addEventListener("change", async ()=>{ await renderEntryCategoryFields(); });
  }
  if(entrySourceSelect){
    entrySourceSelect.addEventListener("change", async ()=>{ await renderEntryCategoryFields(); });
  }
  await renderEntryCategoryFields();

  // Settings sidebar handling
  const settingsBtn = document.getElementById('settings-toggle');
  const sidebarSettingsBtn = document.getElementById('sidebar-settings');
  const sidebar = document.getElementById('settings-sidebar');
  const overlay = document.getElementById('settings-overlay');
  const settingsClose = document.getElementById('settings-close');

  const appHeader = document.querySelector('header');
  const appMain = document.querySelector('main');
  const appFooter = document.querySelector('.app-copyright');
  if(sidebar && overlay){
    settingsDialogController = createDialogController({
      dialog: sidebar,
      overlay,
      trigger: settingsBtn,
      inertRoots: [appHeader, appMain, appFooter]
    });
  }
  function openSettings(triggerEl = settingsBtn){
    if(settingsDialogController) settingsDialogController.open(triggerEl);
  }
  function closeSettings(){
    if(settingsDialogController) settingsDialogController.close();
  }
  function toggleSettings(triggerEl = settingsBtn){
    if(!sidebar) return;
    if(sidebar.classList.contains('open')) closeSettings();
    else openSettings(triggerEl);
  }

  if(settingsBtn) settingsBtn.addEventListener('click', ()=> toggleSettings(settingsBtn));
  if(sidebarSettingsBtn) sidebarSettingsBtn.addEventListener('click', ()=> toggleSettings(sidebarSettingsBtn));
  if(overlay) overlay.addEventListener('click', closeSettings);
  if(settingsClose) settingsClose.addEventListener('click', closeSettings);
  const headerBackBtn = document.getElementById('header-back');
  if(headerBackBtn){
    headerBackBtn.addEventListener('click', ()=> goHeaderBack());
  }
  const headerGoogleBtn = document.getElementById('header-login-google');
  if(headerGoogleBtn){
    headerGoogleBtn.addEventListener('click', ()=>{
      requestGoogleAccessTokenFromClick();
    });
  }
  const headerLogoutBtn = document.getElementById('header-logout');
  if(headerLogoutBtn){
    headerLogoutBtn.addEventListener('click', async ()=>{ await logoutToLogin(); });
  }

  function syncMenuLanguageSelection(lang){
    const canonical = normalizeLanguage(lang || state.language);
    document.querySelectorAll('#screen-menu .lang-btn[data-lang]').forEach(btn=>{
      const btnLang = normalizeLanguage(btn.getAttribute('data-lang'));
      btn.classList.toggle('is-selected', btnLang === canonical);
    });
  }

  function setFeedbackStatus(message, isError){
    const status = document.getElementById("feedback-status");
    if(!status) return;
    status.textContent = String(message || "");
    status.style.color = isError ? "#ffd6d6" : "rgba(255,255,255,.9)";
  }

  function prefillFeedbackContact(){
    const contactEl = document.getElementById("feedback-contact");
    if(contactEl && state.currentUserEmail && !String(contactEl.value || "").trim()){
      contactEl.value = String(state.currentUserEmail);
    }
  }

  function initFeedbackForm(){
    const form = document.getElementById("feedback-form");
    if(!form) return;
    const categoryEl = document.getElementById("feedback-type");
    const messageEl = document.getElementById("feedback-message");
    prefillFeedbackContact();
    form.addEventListener("submit", (event)=>{
      event.preventDefault();
      const contactEl = document.getElementById("feedback-contact");
      const category = String(categoryEl && categoryEl.value || "General feedback").trim();
      const contact = String(contactEl && contactEl.value || "").trim();
      const message = String(messageEl && messageEl.value || "").trim();
      if(!message){
        setFeedbackStatus(tOr("feedback_write_message_before_send", "Please write a message before sending."), true);
        if(messageEl) messageEl.focus();
        return;
      }
      const subject = `Medical Dictionary - ${category}`;
      const bodyLines = [
        `Category: ${category}`,
        `Contact email: ${contact || state.currentUserEmail || "not provided"}`,
        `Language: ${normalizeLanguage(state.language)}`,
        `Date: ${new Date().toISOString()}`,
        "",
        "Message:",
        message
      ];
      const mailto = `mailto:medicaldictionaryjlf@gmail.com?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(bodyLines.join("\n"))}`;
      window.location.href = mailto;
      setFeedbackStatus(tOr("feedback_opening_mail_app", "Opening your mail app..."), false);
    });
  }

  // Hero language buttons
  document.querySelectorAll('.lang-btn').forEach(btn=>{
    btn.addEventListener('click', async (e)=>{
      e.preventDefault();
      const lang = btn.getAttribute('data-lang');
      if(btn.closest('#screen-menu')){
        document.querySelectorAll('#screen-menu .lang-btn').forEach(x=>x.classList.remove('is-selected'));
        btn.classList.add('is-selected');
      }
      await setLanguage(lang);
      syncMenuLanguageSelection(lang);
    });
  });
  syncMenuLanguageSelection(state.language);
  initFeedbackForm();

  // Text size selection (7 steps)
  const sizeSlider = document.getElementById('text-size-slider');
  const savedSize = localStorage.getItem(TEXT_SIZE_KEY) || '4';
  applyTextSize(savedSize);
  syncTextSizeForViewport({ force: true });
  if(sizeSlider){
    sizeSlider.value = savedSize;
    sizeSlider.addEventListener('input', ()=> applyTextSize(sizeSlider.value));
  }
  const themeLightBtn = document.getElementById("theme-light");
  const themeDarkBtn = document.getElementById("theme-dark");
  refreshThemeButtons();
  if(themeLightBtn){
    themeLightBtn.addEventListener("click", ()=> applyTheme("light", { persist: true }));
  }
  if(themeDarkBtn){
    themeDarkBtn.addEventListener("click", ()=> applyTheme("dark", { persist: true }));
  }

  wireGoogleBtnOnce();
  ensureGisScriptLoaded().catch(e => {
    console.warn("Google Identity Services preload failed:", e);
  });

  function openGuestModal(){
    const ov = document.getElementById('guest-overlay');
    if(ov) ov.classList.remove('hidden');
  }
  function closeGuestModal(){
    const ov = document.getElementById('guest-overlay');
    if(ov) ov.classList.add('hidden');
  }

  on('continue-guest','click', ()=> openGuestModal());
  on('continue-auth','click', ()=> showScreen('screen-submenu'));
  const shellHome=document.getElementById('shell-home');
  if(shellHome){shellHome.addEventListener('shell-home-request',()=>showScreen('screen-submenu'));shellHome.addEventListener('click',()=>showScreen('screen-submenu'));}
  on('settings-feedback-open','click', ()=>{
    closeSettings();
    prefillFeedbackContact();
    showScreen('screen-feedback');
  });
  on('guest-back','click', ()=> closeGuestModal());
  on('guest-continue','click', ()=>{
    closeGuestModal();
    showScreen('screen-submenu');
  });
  on('to-search','click', ()=> {
    showScreen('screen-search');
    const datasetSelect = document.getElementById('search-dataset');
    const selectedGroup = datasetSelect ? datasetSelect.value : "all";
    setFeatureStatus('search-results', tOr("loading", "Loading..."), "loading");
    if(selectedGroup === "all"){
      scheduleAnySearchWarmup(async ()=>{});
    } else {
      ensureMedicalDatasetsLoaded(getSearchDatasetKeysForSelection(selectedGroup));
    }
    debounceMainSearch();
  });
  on('to-lab-parameters','click', async ()=> {
    showScreen('screen-lab-parameters');
    setFeatureStatus('lab-parameters-results', tOr("loading", "Loading..."), "loading");
    try{
      await ensureMedicalDatasetsLoaded([LAB_DATASET_KEY]);
      refreshLabParametersUI();
    }catch(e){
      setFeatureStatus('lab-parameters-results', tOr("feature_load_failed", "Failed to load this section."), "error");
    }
  });
  on('to-pharmacology','click', async ()=> {
    await openPharmacologyScreen();
  });
  on('to-entry','click', ()=> {
    showScreen('screen-entry');
    renderEntryHistory();
  });
  const entryHistoryList = document.getElementById('entry-history-list');
  if(entryHistoryList){
    entryHistoryList.addEventListener('click', async (event)=>{
      const btn = event.target && event.target.closest ? event.target.closest('[data-entry-delete-id]') : null;
      if(!btn) return;
      await deleteEntryHistoryItem(btn.getAttribute('data-entry-delete-id'));
    });
  }
  on('to-latin-terminology','click', async ()=> {
    showScreen('screen-latin-terminology');
    setFeatureStatus('latin-search-results', tOr("loading", "Loading..."), "loading");
    try{
      await ensureMedicalDatasetsLoaded([LATIN_DATASET_KEY]);
      refreshLatinTerminologyUI();
    }catch(e){
      setFeatureStatus('latin-search-results', tOr("feature_load_failed", "Failed to load this section."), "error");
    }
  });
  on('to-courses','click', async ()=> {
    await openLatinCourseScreen();
  });
  on('to-quiz','click', async ()=> {
    showScreen('screen-quiz');
    setQuizSetupCollapsed(false);
    const quizScore = document.getElementById('quiz-score');
    if(quizScore) quizScore.textContent = tOr("loading", "Loading...");
    try{
      await ensureFlashcardsV2DataLoaded();
      renderQuizGeneratorUi();
      renderQuizStudioInsights();
    }catch(e){
      if(quizScore) quizScore.textContent = tOr("feature_load_failed", "Failed to load this section.");
    }
  });
  on('to-biophysics-tf','click', async ()=> {
    await ensureBiophysicsTfLoaded();
    startBiophysicsTfSession();
    showScreen('screen-biophysics-tf');
  });
  on('to-flashcards','click', async ()=> {
    showScreen('screen-flashcards');
    setFlashcardsBuilderCollapsed(false);
    const flashcardsMsg = document.getElementById('flashcards-builder-msg');
    if(flashcardsMsg) flashcardsMsg.textContent = tOr("loading", "Loading...");
    try{
      await ensureFlashcardsV2DataLoaded();
      refreshFlashcardsBuilderUI();
      renderFlashcardsPlayer();
    }catch(e){
      if(flashcardsMsg) flashcardsMsg.textContent = tOr("feature_load_failed", "Failed to load this section.");
    }
  });
  on('to-muscle-training','click', async ()=> {
    showScreen('screen-muscle-training');
    setMuscleQuizSetupCollapsed(false);
    setFeatureStatus('muscle-region-list', tOr("loading", "Loading..."), "loading");
    try{
      await ensureAnatomyWorkspaceDatasetLoaded();
      refreshMuscleTrainingUI();
    }catch(e){
      setFeatureStatus('muscle-region-list', tOr("feature_load_failed", "Failed to load this section."), "error");
    }
  });
  on('to-anamnesis','click', async ()=> {
    showScreen('screen-anamnesis');
    await ensureAnamnesisDictionaryLoaded();
    await ensureAnamnesisRegistryReady();
    showAnamnesisPatientListView({ focus: false });
    updateAnamnesisRegistryOverview();
  });

  const searchInput = document.getElementById('search-input');
  const resultsDiv = document.getElementById('search-results');
  const datasetSelect = document.getElementById('search-dataset');
  const labSearchInput = document.getElementById('lab-parameters-search-input');
  const labResultsDiv = document.getElementById('lab-parameters-results');
  const labAvailableTags = document.getElementById('lab-parameters-tags-available');
  const labClearFiltersBtn = document.getElementById('lab-parameters-clear-filters');
  populateSearchDatasetSelect();

  bindStickyResultsOffset('#screen-search', resultsDiv);
  bindStickyResultsOffset('#screen-lab-parameters', labResultsDiv);
  if(labSearchInput){
    labSearchInput.addEventListener('input', handleLabSearchInput);
  }
  if(labAvailableTags){
    labAvailableTags.addEventListener('click', (event)=>{
      const btn = event.target instanceof Element ? event.target.closest('[data-tag-key]') : null;
      if(!btn) return;
      toggleLabTag(btn.getAttribute('data-tag-key') || '');
    });
  }
  if(labClearFiltersBtn){
    labClearFiltersBtn.addEventListener('click', clearLabFilters);
  }

  const muscleSearchInput = document.getElementById('muscle-search-input');
  if(muscleSearchInput){
    muscleSearchInput.addEventListener('input', renderMuscleSearchResults);
  }
  const muscleSearchField = document.getElementById('muscle-search-field');
  if(muscleSearchField){
    const savedRaw = localStorage.getItem(MUSCLE_SEARCH_FIELD_KEY);
    const saved = savedRaw === 'type_of_movement' ? 'movement_function' : savedRaw;
    muscleSearchField.addEventListener('change', renderMuscleSearchResults);
    muscleSearchField.addEventListener('change', ()=>{
      localStorage.setItem(MUSCLE_SEARCH_FIELD_KEY, muscleSearchField.value);
    });
  }
  populateAnatomySearchFieldOptions();
  syncAnatomySearchPlaceholder();
  syncAnatomyDatasetCopy();
  if(muscleSearchField){
    const savedRaw = localStorage.getItem(MUSCLE_SEARCH_FIELD_KEY);
    const saved = savedRaw === 'type_of_movement' ? 'details' : savedRaw;
    if(saved && [...muscleSearchField.options].some(o=>o.value === saved)) muscleSearchField.value = saved;
  }
  onOptional('muscle-quiz-start','click', ()=> startMuscleQuiz());
  onOptional('muscle-quiz-reveal','click', ()=>{ muscleQuizRevealed = true; renderMuscleQuizFields(); });
  onOptional('muscle-quiz-next','click', ()=> showNextMuscle());

  const latinSearchInput = document.getElementById('latin-search-input');
  if(latinSearchInput){
    latinSearchInput.addEventListener('input', renderLatinSearchResults);
  }
  const latinSearchField = document.getElementById('latin-search-field');
  if(latinSearchField){
    latinSearchField.addEventListener('change', ()=>{
      localStorage.setItem(LATIN_SEARCH_FIELD_KEY, latinSearchField.value);
      renderLatinSearchResults();
    });
  }
  const latinSearchPos = document.getElementById('latin-search-pos');
  if(latinSearchPos){
    latinSearchPos.addEventListener('change', ()=>{
      localStorage.setItem(LATIN_SEARCH_POS_KEY, latinSearchPos.value);
      renderLatinSearchResults();
    });
  }
  onOptional('latin-quiz-start','click', ()=> startLatinQuiz());
  onOptional('latin-quiz-reveal','click', ()=>{ latinQuizRevealed = true; renderLatinQuizFields(); });
  onOptional('latin-quiz-next','click', ()=> showNextLatinTerm());
  onOptional('course-start-lesson','click', ()=> {
    const lesson = getActiveCourseLesson();
    if(!lesson) return;
    if(!lesson.exercises || lesson.exercises.length === 0){
      if(typeof lesson.generateExercises === "function"){
        generateLatinCourseLessonExercises(lesson.id, { scrollToDrill: true });
        return;
      }
      nextLatinCourseExercise();
      return;
    }
    renderLatinCourseExercise();
    document.querySelector('.course-drill-panel')?.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
  });
  onOptional('course-check','click', ()=> checkLatinCourseExercise());
  onOptional('course-next','click', ()=> nextLatinCourseExercise());
  onOptional('course-reset-progress','click', ()=> resetLatinCourseProgress());
  onOptional('course-statistics-toggle','click', ()=> {
    const panel = document.getElementById('course-statistics-panel');
    setCourseStatisticsOpen(panel ? panel.classList.contains('hidden') : true);
  });
  onOptional('course-back-catalog','click', ()=> showLatinCourseCatalog());
  onOptional('course-show-lessons','click', ()=> {
    document.getElementById('course-shell')?.classList.add('show-map');
  });
  onOptional('course-show-current','click', ()=> {
    document.getElementById('course-shell')?.classList.remove('show-map');
  });
  const courseCatalogList = document.getElementById('course-catalog-list');
  if(courseCatalogList){
    courseCatalogList.addEventListener('click', async event => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-course-open]') : null;
      if(!btn) return;
      const courseId = btn.getAttribute('data-course-open') || '';
      selectLatinCourse(courseId);
    });
  }
  const courseLessonList = document.getElementById('course-lesson-list');
  if(courseLessonList){
    courseLessonList.addEventListener('click', event => {
      const btn = event.target && event.target.closest ? event.target.closest('[data-course-lesson]') : null;
      if(!btn || btn.disabled) return;
      setActiveCourseLesson(btn.getAttribute('data-course-lesson'));
    });
  }
  const courseLessonContent = document.getElementById('course-lesson-content');
  if(courseLessonContent){
    courseLessonContent.addEventListener('change', event => {
      const target = event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement ? event.target : null;
      if(!target) return;
      if(target.id === 'course-card-pos-filter'){
        latinCourseState.studyCardPartOfSpeechFilter = target.value || 'all';
        renderLatinCourseLessonContent(getActiveCourseLesson());
        return;
      }
      if(target.id === 'course-card-coloring'){
        latinCourseState.studyCardColoringEnabled = !!target.checked;
        renderLatinCourseLessonContent(getActiveCourseLesson());
        return;
      }
      if(target.id === 'course-card-color-intensity'){
        latinCourseState.studyCardColorIntensity = normalizeCourseColorIntensity(target.value);
        renderLatinCourseLessonContent(getActiveCourseLesson());
      }
    });
  }

  const anamForm = document.getElementById('anamnesis-form');
  if(anamForm){
    initializeAnamnesisRegistry();
    initAnamnesisRepeaters(null);
    initAnamnesisSectionsDrawer();
    initAnamnesisNotesDrawer();
    syncAnamnesisMobileToolbar();
    updateGynecologicalVisibility(anamForm);
    updateAutomaticBmi(anamForm);
    updateSplExaminationRegionVisibility(anamForm);
    anamForm.addEventListener('input', (event)=>{
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetName = target && "name" in target ? String(target.name || "") : "";
      if(targetName === "ident_dob"){
        syncAgeFromDob(anamForm);
      }
      if(targetName === "vital_weight" || targetName === "vital_height"){
        updateAutomaticBmi(anamForm);
      }
      if(handleSplExaminationStatusChange(target, anamForm)){
        updateAnamnesisDocumentationProgress();
      }
      if(targetName === "ident_sex"){
        updateGynecologicalVisibility(anamForm);
      } else if(targetName.startsWith("gyn_")){
        updateGynecologicalDetailVisibility(anamForm);
      }
      if(targetName === "ident_full_name" || targetName === "chief_complaint" || targetName === "ident_age"){
        syncInternalFormToMeta(targetName);
        updateAnamnesisMobileHeaderPreview();
      }
      scheduleAnamnesisSave();
    });
    anamForm.addEventListener('change', (event)=>{
      const target = event.target instanceof HTMLElement ? event.target : null;
      const targetName = target && "name" in target ? String(target.name || "") : "";
      if(targetName === "ident_dob"){
        syncAgeFromDob(anamForm);
      }
      if(targetName === "vital_weight" || targetName === "vital_height"){
        updateAutomaticBmi(anamForm);
      }
      if(targetName === "ident_sex"){
        updateGynecologicalVisibility(anamForm);
        rebuildAnamnesisSectionNavigator();
        updateAnamnesisDocumentationProgress();
      } else if(targetName.startsWith("gyn_")){
        updateGynecologicalDetailVisibility(anamForm);
        updateAnamnesisDocumentationProgress();
      }
      scheduleAnamnesisSave();
    });
  }
  const anamMetaType = document.getElementById("anamnesis-patient-type");
  if(anamMetaType){
    anamMetaType.addEventListener("change", async ()=>{
      const requestedType = anamMetaType.value;
      await handleAnamnesisTypeChange(requestedType);
      updateAnamnesisMobileHeaderPreview();
    });
  }
  const anamLayoutMode = document.getElementById("anamnesis-layout-mode");
  if(anamLayoutMode){
    anamLayoutMode.value = anamnesisLayoutMode;
    anamLayoutMode.addEventListener("change", ()=>{
      setAnamnesisLayoutMode(anamLayoutMode.value);
    });
  }
  const anamInputMode = document.getElementById("anamnesis-input-mode");
  if(anamInputMode){
    anamInputMode.value = anamnesisInputMode;
    anamInputMode.addEventListener("change", ()=>{
      setAnamnesisInputMode(anamInputMode.value);
    });
  }
  const anamnesisPatientSearch = document.getElementById("anamnesis-patient-search");
  if(anamnesisPatientSearch){
    anamnesisPatientSearch.addEventListener("input", renderAnamnesisPatientList);
  }
  onOptional('anamnesis-next-incomplete', 'click', jumpToNextIncompleteAnamnesisSection);
  document.querySelectorAll('[data-anamnesis-workflow]').forEach(btn=>{
    btn.addEventListener('click', ()=> setAnamnesisWorkflowPickerValue(btn.dataset.anamnesisWorkflow || 'internal'));
  });
  on('anamnesis-save', 'click', ()=> saveAnamnesisForm());
  onOptional('anamnesis-report', 'click', openStructuredAnamnesisReport);
  onOptional('anamnesis-mobile-report', 'click', openStructuredAnamnesisReport);
  onOptional('anamnesis-report-copy', 'click', copyStructuredAnamnesisReport);
  onOptional('anamnesis-report-close', 'click', ()=> setAnamnesisReportModalOpen(false));
  onOptional('anamnesis-report-done', 'click', ()=> setAnamnesisReportModalOpen(false));
  on('anamnesis-show-patients', 'click', ()=> showAnamnesisPatientListView({ focus: true }));
  onOptional('anamnesis-mobile-save', 'click', ()=> saveAnamnesisForm());
  onOptional('anamnesis-mobile-back', 'click', ()=> showAnamnesisPatientListView({ focus: true }));
  on('anamnesis-add-patient', 'click', ()=>{
    setAnamnesisWorkflowPickerValue("internal");
    const modal = document.getElementById("anamnesis-patient-modal");
    if(modal){
      modal.classList.remove("hidden");
      modal.setAttribute("aria-hidden", "false");
    }
  });
  onOptional('anamnesis-empty-create', 'click', ()=>{
    const addButton = document.getElementById("anamnesis-add-patient");
    if(addButton) addButton.click();
  });
  on('anamnesis-modal-cancel', 'click', ()=>{
    const modal = document.getElementById("anamnesis-patient-modal");
    if(modal){
      modal.classList.add("hidden");
      modal.setAttribute("aria-hidden", "true");
    }
  });
  on('anamnesis-modal-create', 'click', async ()=>{
    const typeEl = document.getElementById("anamnesis-new-type");
    await createAnamnesisPatientRecord({
      anamnesisType: typeEl ? typeEl.value : "internal"
    });
    [typeEl].forEach(el=>{
      if(!el) return;
      if(el.tagName && el.tagName.toLowerCase() === "select") el.value = "internal";
      else el.value = "";
    });
    setAnamnesisWorkflowPickerValue("internal");
    const modal = document.getElementById("anamnesis-patient-modal");
    if(modal){
      modal.classList.add("hidden");
      modal.setAttribute("aria-hidden", "true");
    }
  });
  const anamnesisReportModal = document.getElementById("anamnesis-report-modal");
  if(anamnesisReportModal){
    anamnesisReportModal.addEventListener("click", (event)=>{
      if(event.target !== anamnesisReportModal) return;
      setAnamnesisReportModalOpen(false);
    });
  }
  const anamnesisPatientModal = document.getElementById("anamnesis-patient-modal");
  if(anamnesisPatientModal){
    anamnesisPatientModal.addEventListener("click", (event)=>{
      if(event.target !== anamnesisPatientModal) return;
      anamnesisPatientModal.classList.add("hidden");
      anamnesisPatientModal.setAttribute("aria-hidden", "true");
    });
  }
  onOptional('anamnesis-type-switch-cancel', 'click', ()=> settleAnamnesisTypeSwitchConfirmation(false));
  onOptional('anamnesis-type-switch-proceed', 'click', ()=> settleAnamnesisTypeSwitchConfirmation(true));
  const anamnesisTypeSwitchModal = document.getElementById("anamnesis-type-switch-modal");
  if(anamnesisTypeSwitchModal){
    anamnesisTypeSwitchModal.addEventListener("click", (event)=>{
      if(event.target !== anamnesisTypeSwitchModal) return;
      settleAnamnesisTypeSwitchConfirmation(false);
    });
  }
  bindAllAnamnesisRepeaterButtons();
  document.querySelectorAll('input[name="pmh_previous_operations"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updatePmhAnaesthesiaVisibility(document.getElementById("anamnesis-form"));
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="pmh_planned_op"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updatePlannedOperationVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="med_misuse"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateMedicationConditionalVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="med_otc"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateMedicationDetailsVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="med_supplements"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateMedicationDetailsVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="blood_transfusion"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateBloodTransfusionVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="blood_transfusion_reaction"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateBloodTransfusionVisibility();
      scheduleAnamnesisSave();
    });
  });
  document.querySelectorAll('input[name="hpi_radiation"]').forEach(el=>{
    el.addEventListener('change', ()=>{
      updateHpiRadiationVisibility();
      scheduleAnamnesisSave();
    });
  });
  ['social-house','social-flat','social-homeless'].forEach(id=>{
    const el = document.getElementById(id);
    if(el) el.addEventListener('change', ()=>{
      normalizeHousingSelection(id);
      updateHousingVisibility();
      scheduleAnamnesisSave();
    });
  });
  ['social_working','social_retired','social_unemployed'].forEach(name=>{
    const el = document.querySelector(`input[name="${name}"]`);
    if(el) el.addEventListener('change', ()=>{
      normalizeEmploymentSelection(name);
      scheduleAnamnesisSave();
    });
  });
  ['social_single','social_married','social_divorced','social_widowed'].forEach(name=>{
    const el = document.querySelector(`input[name="${name}"]`);
    if(el) el.addEventListener('change', ()=>{
      normalizeMaritalSelection(name);
      scheduleAnamnesisSave();
    });
  });
  ['social_alone','social_family'].forEach(name=>{
    const el = document.querySelector(`input[name="${name}"]`);
    if(el) el.addEventListener('change', ()=>{
      normalizeLivingSelection(name);
      scheduleAnamnesisSave();
    });
  });
  ['family_parents_both','family_parents_one','family_parents_none'].forEach(name=>{
    const el = document.querySelector(`input[name="${name}"]`);
    if(el) el.addEventListener('change', ()=>{
      normalizeParentsAliveSelection(name);
      scheduleAnamnesisSave();
    });
  });
  const notesText = document.getElementById("anamnesis-notes-text");
  if(notesText) notesText.addEventListener("input", scheduleAnamnesisSave);

  on('anamnesis-clear','click', ()=>{
    if(confirm(tOr("anamnesis_clear_confirm", "Clear the whole anamnesis form? This cannot be undone."))){
      clearAnamnesisForm();
    }
  });

  if(datasetSelect && searchInput){
    datasetSelect.addEventListener('change', ()=>{
      const selectedGroup = datasetSelect.value || "all";
      if(selectedGroup !== "all"){
        ensureMedicalDatasetsLoaded(getSearchDatasetKeysForSelection(selectedGroup));
        if(selectedGroup === "pharmacology"){
          ensurePharmacologyIndexLoaded();
        }
      } else {
        scheduleAnySearchWarmup(async ()=>{});
        schedulePharmacologyWarmup(async ()=>{});
      }
      debounceMainSearch();
    });
  }

  if(searchInput && resultsDiv){
    searchInput.addEventListener('input', debounceMainSearch);
  }
  const searchFilterChips = document.querySelectorAll('[data-search-dataset]');
  if(searchFilterChips.length && datasetSelect){
    const syncSearchFilterChips = ()=>{
      const current = String(datasetSelect.value || "all");
      searchFilterChips.forEach(btn => {
        const active = String(btn.getAttribute('data-search-dataset') || "") === current;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      });
    };
    syncSearchFilterChips();
    searchFilterChips.forEach(btn => {
      btn.addEventListener('click', ()=>{
        const next = String(btn.getAttribute('data-search-dataset') || "");
        if(!next) return;
        datasetSelect.value = next;
        syncSearchFilterChips();
        runMainSearchNow();
      });
    });
    datasetSelect.addEventListener('change', syncSearchFilterChips);
  }


  on('save-term','click', async ()=>{
    const fields = [...document.querySelectorAll('#entry-dynamic-fields [data-entry-col]')];
    const rowValues = {};
    for(const el of fields){
      const key = String(el.getAttribute("data-entry-col") || "").trim();
      if(!key) continue;
      rowValues[key] = String(el.value || "").trim();
    }
    const category = getEntryCategory();
    const sourceDataset = getEntrySelectedDatasetKey();
    const adapter = getDatasetAdapterByKey(sourceDataset);
    const pickFromAliases = (aliases)=>{
      const list = Array.isArray(aliases) ? aliases : [aliases];
      for(const col of list){
        const key = String(col || "").trim();
        if(!key) continue;
        const value = String(rowValues[key] || "").trim();
        if(value) return value;
      }
      return "";
    };
    const english = pickFromAliases(adapter && adapter.columns ? adapter.columns.en : []);
    const german = pickFromAliases(adapter && adapter.columns ? adapter.columns.de : []);
    const slovak = pickFromAliases(adapter && adapter.columns ? adapter.columns.sk : []);
    const latin = pickFromAliases(adapter && adapter.columns ? adapter.columns.la : []);
    const defText = pickFromAliases(adapter && adapter.columns ? adapter.columns.definition : []);
    const notesText = pickFromAliases(adapter && adapter.columns ? adapter.columns.notes : []);
    const notesWithCategory = [defText, notesText].filter(Boolean).join("\n\n");
    const hasAnyValue = Object.values(rowValues).some(v => !!String(v || "").trim());
    if(!hasAnyValue){
      const em = document.getElementById('entry-msg');
      if(em) em.textContent = "Fill at least one field before saving.";
      return;
    }

    const term = {
      id: (typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function")
        ? `term:${crypto.randomUUID()}`
        : `term:${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`,
      english,
      german,
      latin,
      slovak,
      notes: notesWithCategory,
      source_dataset: sourceDataset || category,
      category,
      category_fields: rowValues,
      created_at: nowIso(),
      updated_at: nowIso()
    };

    if(isProfileSessionActive()){
      upsertProfileTermFromRow(term);
      await saveUserProfileNow("save_term");
    } else {
      const terms = getLocalTerms();
      terms.unshift(term);
      setLocalTerms(terms);
    }

    const em = document.getElementById('entry-msg');
    if(em){
      em.textContent = isProfileSessionActive()
        ? ((t('Term saved successfully!') || 'Term saved successfully!') + ' (Google Drive)')
        : ((t('Term saved successfully!') || 'Term saved successfully!') + ' (guest)');
    }
    renderEntryHistory();
    fields.forEach(f=>{ f.value=''; });
    await renderEntryCategoryFields();
  });

  on('start-quiz','click', ()=> startQuiz());
  on('quiz-end-session','click', ()=> {
    quizEngine.finishQuiz();
    renderQuizUI();
  });
  on('quiz-skip','click', ()=> {
    quizEngine.skipQuestion();
    renderQuizUI();
  });
  on('quiz-preset-balanced','click', ()=> applyQuizStudioPreset('balanced'));
  on('quiz-preset-exam','click', ()=> applyQuizStudioPreset('exam'));
  on('quiz-preset-speed','click', ()=> applyQuizStudioPreset('speed'));
  on('quiz-preset-recovery','click', ()=> applyQuizStudioPreset('recovery'));
  document.querySelectorAll('[data-quiz-session-mode]').forEach(button => button.addEventListener('click', ()=> setQuizSessionMode(button.getAttribute('data-quiz-session-mode'))));
  on('quiz-swap-direction','click', ()=> {
    const front = document.getElementById('quiz-front-field');
    const back = document.getElementById('quiz-back-field');
    if(!front || !back) return;
    const previous = front.value;
    front.value = back.value;
    back.value = previous;
    quizGeneratorFrontFieldKey = front.value;
    quizGeneratorBackFieldKey = back.value;
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
  });
  on('quiz-settings-toggle','click', ()=> setQuizSetupCollapsed(false));
  on('quiz-builder-toggle','click', ()=> setQuizSetupCollapsed(false));
  on('quiz-resume','click', ()=> setQuizSetupCollapsed(true));
  on('flashcards-builder-toggle','click', ()=> setFlashcardsBuilderCollapsed(false));
  on('flashcards-resume','click', ()=> setFlashcardsBuilderCollapsed(true));
  onOptional('muscle-quiz-settings-toggle','click', ()=> setMuscleQuizSetupCollapsed(false));
  on('biophysics-answer-true','click', ()=> answerBiophysicsTf(true));
  on('biophysics-answer-false','click', ()=> answerBiophysicsTf(false));
  on('biophysics-tf-next','click', ()=> nextBiophysicsTfQuestion());
  on('biophysics-tf-restart','click', async ()=> {
    if(!confirm("Do you really want to restart this session?")) return;
    await ensureBiophysicsTfLoaded();
    startBiophysicsTfSession();
  });
  const biophysicsAutoNext = document.getElementById('biophysics-tf-auto-next');
  if(biophysicsAutoNext){
    biophysicsAutoNext.checked = getBiophysicsTfAutoNextEnabled();
    biophysicsAutoNext.addEventListener('change', ()=>{
      setBiophysicsTfAutoNextEnabled(!!biophysicsAutoNext.checked);
    });
  }
  bindBiophysicsTfKeybindInput('biophysics-key-true-primary', 'truePrimary');
  bindBiophysicsTfKeybindInput('biophysics-key-true-secondary', 'trueSecondary');
  bindBiophysicsTfKeybindInput('biophysics-key-false-primary', 'falsePrimary');
  bindBiophysicsTfKeybindInput('biophysics-key-false-secondary', 'falseSecondary');
  bindBiophysicsTfKeybindInput('biophysics-key-next', 'next');
  const biophysicsKeybindReset = document.getElementById('biophysics-keybind-reset');
  if(biophysicsKeybindReset){
    biophysicsKeybindReset.addEventListener('click', ()=>{
      setBiophysicsTfKeybinds(BIOPHYSICS_TF_DEFAULT_KEYBINDS);
    });
  }
  renderBiophysicsTfShortcutSummary();
  renderBiophysicsTfKeybindInputs();
  if(document.getElementById('flashcard-back')){
    on('flashcard-back','click', ()=> showScreen('screen-submenu'));
  }
  document.addEventListener('keydown', handleQuizKeyboardShortcuts);
  document.addEventListener('keydown', handleFlashcardsKeyboardShortcuts);
  document.addEventListener('keydown', handleBiophysicsTfKeyboard);

  updateAuthUI();
  refreshLabParametersUI();
  initQuizGeneratorUI();
  renderQuizStudioInsights();
  renderQuizUI();
  initFlashcardsV2();

  const savedSession = sessionStorage.getItem(NAV_SESSION_KEY) || "";
  const route = getRouteFromLocation();
  const start =
    route ? getScreenForRoute(route) :
    (savedSession && document.getElementById(savedSession)) ? savedSession :
    "screen-menu";

  showScreen(start, { replaceHistory: true, skipNavStack: true });
  await prepareScreenAfterNavigation(start);
  applyTranslationsToDom();
}


const QUIZ_PROGRESS_KEY = "quiz/progress_v1";
const QUIZ_SESSIONS_KEY = "quiz/sessions_v1";
const QUIZ_CUSTOM_KEY = "quiz/custom_quizzes_v1";
const QUIZ_SCREEN_MODE_KEY = "quiz/screen_mode_v1";
const QUIZ_SESSION_MODE_KEY = "quiz/session_mode_v1";
const QUIZ_MAX_SESSIONS = 100;
let quizLastFinishedState = null;
let quizBuilderEditingId = null;
let quizBuilderSelectedIds = new Set();
let quizBuilderDomainKey = "";
let quizBuilderSubdivision1 = "";
let quizBuilderSubdivision2 = "";
let quizBuilderFrontFieldKey = "";
let quizBuilderBackFieldKey = "";
let quizGeneratorDomainKey = "";
let quizGeneratorSubdivision1 = [];
let quizGeneratorSubdivision2 = [];
let quizGeneratorSubdivision3 = [];
let quizGeneratorFrontFieldKey = "";
let quizGeneratorBackFieldKey = "";
let quizSessionMode = String(localStorage.getItem(QUIZ_SESSION_MODE_KEY) || "study") === "exam" ? "exam" : "study";

function getQuizScreenMode(){
  return "studio";
}

function setQuizScreenMode(mode){
  const studioSection = document.getElementById("quiz-studio-section");
  localStorage.setItem(QUIZ_SCREEN_MODE_KEY, "studio");
  if(studioSection) studioSection.classList.remove("hidden");
}

function renderQuizSessionModeUi(){
  document.querySelectorAll('[data-quiz-session-mode]').forEach(button => {
    const active = String(button.getAttribute('data-quiz-session-mode') || '') === quizSessionMode;
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const screen = document.getElementById('screen-quiz');
  if(screen) screen.dataset.sessionMode = quizSessionMode;
}

function setQuizSessionMode(mode){
  quizSessionMode = String(mode || '') === 'exam' ? 'exam' : 'study';
  localStorage.setItem(QUIZ_SESSION_MODE_KEY, quizSessionMode);
  renderQuizSessionModeUi();
  renderQuizStudioInsights();
}

function genId(prefix){
  if(typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function"){
    return `${prefix}${crypto.randomUUID()}`;
  }
  return `${prefix}${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
}

function readCustomQuizzes(){
  if(isProfileSessionActive()){
    const data = userProfile.learning.custom_quizzes || { items: [] };
    if(!Array.isArray(data.items)) data.items = [];
    data.items = data.items.filter(x => x && typeof x === "object");
    return deepClone(data);
  }
  const data = readJsonLS(QUIZ_CUSTOM_KEY, { items: [] }) || { items: [] };
  if(!Array.isArray(data.items)) data.items = [];
  data.items = data.items.filter(x => x && typeof x === "object");
  return data;
}

function writeCustomQuizzes(data){
  const normalized = data || { items: [] };
  if(isProfileSessionActive()){
    userProfile.learning.custom_quizzes = {
      items: Array.isArray(normalized.items) ? normalized.items.filter(x => x && typeof x === "object") : []
    };
    markProfileDirty();
    return;
  }
  writeJsonLS(QUIZ_CUSTOM_KEY, normalized);
}

function toCategoryFilters(raw){
  const text = String(raw || "").trim();
  if(!text) return [];
  return text.split(",").map(x => x.trim()).filter(Boolean);
}

function getQuizBuilderFieldQueryFromForm(){
  return {
    domainKey: String(quizBuilderDomainKey || ""),
    subdivision1: String(quizBuilderSubdivision1 || ""),
    subdivision2: String(quizBuilderSubdivision2 || ""),
    frontFieldKey: String(document.getElementById("qb-front-field")?.value || quizBuilderFrontFieldKey || ""),
    backFieldKey: String(document.getElementById("qb-back-field")?.value || quizBuilderBackFieldKey || "")
  };
}

function getQuizBuilderPairKeysFromQuery(fieldQuery){
  const q = fieldQuery || {};
  const domain = String(q.domainKey || "domain");
  const front = String(q.frontFieldKey || "front");
  const back = String(q.backFieldKey || "back");
  return {
    fromField: `field:${domain}:${front}`,
    toField: `field:${domain}:${back}`
  };
}

function getQuizBuilderPairKeysFromForm(){
  return getQuizBuilderPairKeysFromQuery(getQuizBuilderFieldQueryFromForm());
}

function canonicalStudyDomainKey(domainKey){
  const key = String(domainKey || "").trim();
  if(key === "anatomy_structures" || key === "anatomy") return "anatomy";
  if(key === "anatomy_question_seed" || key === "anatomy_question_graph" || key === "anatomy_questions") return "anatomy_questions";
  return key;
}

function makeDomainFieldPairKey(domainKey, fieldKey){
  return `field:${canonicalStudyDomainKey(domainKey)}:${String(fieldKey || "").trim()}`;
}

function parseDomainFieldPairKey(value){
  const raw = String(value || "");
  if(!raw.startsWith("field:")) return null;
  const parts = raw.split(":");
  if(parts.length < 3) return null;
  return {
    domainKey: canonicalStudyDomainKey(parts[1]),
    fieldKey: String(parts.slice(2).join(":") || "").trim()
  };
}

function buildQuizCandidatesFromFieldQuery(fieldQuery){
  const q = fieldQuery || {};
  if(!flashcardsV2State.loaded) return [];
  const domainKey = canonicalStudyDomainKey(q.domainKey);
  if(!domainKey) return [];
  const adapter = flashcardsV2State.adapterByKey.get(domainKey);
  if(!adapter) return [];
  const frontField = adapter.fieldByKey.get(String(q.frontFieldKey || ""));
  const backField = adapter.fieldByKey.get(String(q.backFieldKey || ""));
  if(!frontField || !backField) return [];
  const queryForSubdivision = {
    subdivision1: q.subdivision1 || "",
    subdivision2: q.subdivision2 || []
  };
  const out = [];
  for(const row of flashcardsV2State.allTerms){
    if(!row || String(row._domain || "") !== domainKey) continue;
    if(!matchesFlashcardsSubdivision(row, adapter, queryForSubdivision)) continue;
    const fromTerm = String(frontField.getValue(row) || "").trim();
    const toTerm = String(backField.getValue(row) || "").trim();
    if(!fromTerm || !toTerm || fromTerm === toTerm) continue;
    out.push({
      termId: String(row._id || ""),
      fromTerm,
      toTerm,
      sourceType: "base",
      sourceDataset: domainKey,
      category: adapter.label || domainKey,
      hasDefinition: hasAnyDefinition(row),
      baseTermKey: String(row._id || ""),
      userTermId: null,
      explanation: getStudyExplanation(row, adapter, [q.frontFieldKey, q.backFieldKey])
    });
  }
  return out;
}

function renderQuizBuilderDomainUi(){
  const domainsEl = document.getElementById("qb-domains");
  const subWrap = document.getElementById("qb-subdivision-wrap");
  const sub1Label = document.getElementById("qb-subdivision1-label");
  const sub1Sel = document.getElementById("qb-subdivision1");
  const sub2Wrap = document.getElementById("qb-subdivision2-wrap");
  const sub2Label = document.getElementById("qb-subdivision2-label");
  const sub2Sel = document.getElementById("qb-subdivision2");
  const frontSel = document.getElementById("qb-front-field");
  const backSel = document.getElementById("qb-back-field");
  if(!domainsEl || !subWrap || !sub1Label || !sub1Sel || !sub2Wrap || !sub2Label || !sub2Sel || !frontSel || !backSel) return;
  if(!flashcardsV2State.loaded) return;

  if(!quizBuilderDomainKey && flashcardsV2State.adapters.length){
    quizBuilderDomainKey = flashcardsV2State.adapters[0].key;
  }

  domainsEl.innerHTML = visibleAdapters.map(adapter => {
    const checked = adapter.key === quizBuilderDomainKey ? " checked" : "";
    return `<label class="checkbox-item"><input type="radio" name="qb-domain" data-qb-domain="${escapeHTML(adapter.key)}"${checked} /> ${escapeHTML(localizeDatasetLabel(adapter.key, adapter.label))}</label>`;
  }).join("");

  const adapter = flashcardsV2State.adapterByKey.get(quizBuilderDomainKey);
  const cfg = getFlashcardsSubdivisionConfig(adapter);
  const domainRows = flashcardsV2State.allTerms.filter(row => row && row._domain === quizBuilderDomainKey);
  if(!cfg){
    subWrap.classList.add("hidden");
    sub2Wrap.classList.add("hidden");
    quizBuilderSubdivision1 = "";
    quizBuilderSubdivision2 = "";
  } else {
    subWrap.classList.remove("hidden");
    sub1Label.textContent = cfg.level1 ? cfg.level1.label : tOr("quiz_subdivision", "Subdivision");
    const opts1 = cfg.level1 ? getSubdivisionOptions(adapter, cfg.level1.key, domainRows) : [];
    sub1Sel.innerHTML = [`<option value="">${escapeHTML(tOr("any", "Any"))}</option>`, ...opts1.map(v => `<option value="${escapeHTML(v)}">${escapeHTML(v)}</option>`)].join("");
    if(opts1.includes(quizBuilderSubdivision1)) sub1Sel.value = quizBuilderSubdivision1;
    else { quizBuilderSubdivision1 = ""; sub1Sel.value = ""; }

    if(cfg.level2){
      sub2Wrap.classList.remove("hidden");
      sub2Label.textContent = cfg.level2.label;
      const rows2 = quizBuilderSubdivision1
        ? domainRows.filter(row => {
            const c1 = adapter.columns[cfg.level1.key];
            return String(row[c1] || "").trim() === quizBuilderSubdivision1;
          })
        : domainRows;
      const opts2 = getSubdivisionOptions(adapter, cfg.level2.key, rows2);
      sub2Sel.innerHTML = [`<option value="">${escapeHTML(tOr("any", "Any"))}</option>`, ...opts2.map(v => `<option value="${escapeHTML(v)}">${escapeHTML(v)}</option>`)].join("");
      if(opts2.includes(quizBuilderSubdivision2)) sub2Sel.value = quizBuilderSubdivision2;
      else { quizBuilderSubdivision2 = ""; sub2Sel.value = ""; }
    } else {
      sub2Wrap.classList.add("hidden");
      quizBuilderSubdivision2 = "";
    }
  }

  const fieldOptions = getFieldOptionsForDomains([quizBuilderDomainKey]);
  frontSel.innerHTML = fieldOptions.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  backSel.innerHTML = fieldOptions.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  const keys = fieldOptions.map(opt => opt.key);
  if(!keys.includes(quizBuilderFrontFieldKey)) quizBuilderFrontFieldKey = keys[0] || "";
  if(!keys.includes(quizBuilderBackFieldKey) || quizBuilderBackFieldKey === quizBuilderFrontFieldKey){
    quizBuilderBackFieldKey = keys.find(k => k !== quizBuilderFrontFieldKey) || quizBuilderFrontFieldKey || "";
  }
  if(quizBuilderFrontFieldKey) frontSel.value = quizBuilderFrontFieldKey;
  if(quizBuilderBackFieldKey) backSel.value = quizBuilderBackFieldKey;
}

function getQuizBuilderConfigFromForm(){
  const fieldQuery = getQuizBuilderFieldQueryFromForm();
  const pair = getQuizBuilderPairKeysFromQuery(fieldQuery);
  const quizType = document.getElementById("qb-type")?.value || "multiple_choice";
  return {
    quizId: quizBuilderEditingId || genId("quiz:"),
    name: String(document.getElementById("qb-name")?.value || "").trim(),
    description: String(document.getElementById("qb-description")?.value || "").trim(),
    type: ["multiple_choice", "matching", "typing"].includes(quizType) ? quizType : "multiple_choice",
    fromField: pair.fromField,
    toField: pair.toField,
    termIds: [],
    filters: {
      fieldQuery,
      sourcePreset: getQuizBuilderSourcePreset(),
      targetCount: getQuizBuilderTargetCount(),
      shufflePool: !!document.getElementById("qb-shuffle-pool")?.checked
    }
  };
}

function applyQuizBuilderConfigToForm(cfg){
  if(!cfg) return;
  const type = String(cfg.type || "multiple_choice");
  const name = String(cfg.name || "");
  const description = String(cfg.description || "");
  const sourcePreset = String((cfg.filters && cfg.filters.sourcePreset) || "all");
  const targetCount = String((cfg.filters && cfg.filters.targetCount) || "20");
  const shufflePool = !cfg.filters || !Object.prototype.hasOwnProperty.call(cfg.filters, "shufflePool") ? true : !!cfg.filters.shufflePool;

  const setValue = (id, val)=>{
    const el = document.getElementById(id);
    if(el) el.value = val;
  };
  setValue("qb-name", name);
  setValue("qb-description", description);
  setValue("qb-type", type);
  setValue("qb-source-preset", sourcePreset);
  setValue("qb-target-count", targetCount);
  const shuffleEl = document.getElementById("qb-shuffle-pool");
  if(shuffleEl) shuffleEl.checked = shufflePool;

  let fq = (cfg.filters && cfg.filters.fieldQuery) || {};
  if(!fq || !fq.domainKey){
    const parsedFrom = parseDomainFieldPairKey(cfg.fromField);
    const parsedTo = parseDomainFieldPairKey(cfg.toField);
    if(parsedFrom && parsedTo && parsedFrom.domainKey === parsedTo.domainKey){
      fq = {
        domainKey: parsedFrom.domainKey,
        subdivision1: "",
        subdivision2: "",
        frontFieldKey: parsedFrom.fieldKey,
        backFieldKey: parsedTo.fieldKey
      };
    }
  }
  quizBuilderDomainKey = canonicalStudyDomainKey(fq.domainKey || quizBuilderDomainKey || "");
  quizBuilderSubdivision1 = String(fq.subdivision1 || "");
  quizBuilderSubdivision2 = String(fq.subdivision2 || "");
  quizBuilderFrontFieldKey = String(fq.frontFieldKey || "");
  quizBuilderBackFieldKey = String(fq.backFieldKey || "");
  renderQuizBuilderDomainUi();

  const quizTypeSel = document.getElementById("quiz-type");
  if(quizTypeSel) quizTypeSel.value = type;
  const fromSel = document.getElementById("quiz-from");
  if(fromSel) fromSel.value = String(cfg.fromField || "");
  const toSel = document.getElementById("quiz-to");
  if(toSel) toSel.value = String(cfg.toField || "");
  const qbFrom = document.getElementById("qb-from");
  if(qbFrom) qbFrom.value = String(cfg.fromField || "");
  const qbTo = document.getElementById("qb-to");
  if(qbTo) qbTo.value = String(cfg.toField || "");

  quizBuilderEditingId = String(cfg.quizId || "");
}

function getWrongTermIdsForPair(fromField, toField){
  const data = progressStore._readProgress();
  const terms = Object.values(data.terms || {}).filter(row => {
    if(!row) return false;
    if(String(row.fromField || "") !== String(fromField || "")) return false;
    if(String(row.toField || "") !== String(toField || "")) return false;
    return Number(row.wrong || 0) > 0;
  });
  terms.sort((a, b) => Number(b.wrong || 0) - Number(a.wrong || 0));
  return [...new Set(terms.map(row => String(row.termId || "").trim()).filter(Boolean))];
}

function getReviewTermIdsForCandidates(candidates){
  const review = getLocalReview();
  const wanted = new Set(review.map(item => `${String(item.base_term_key || "")}|${String(item.base_dataset || "")}|${String(item.user_term_id || "")}`));
  return candidates
    .filter(candidate => wanted.has(`${String(candidate.baseTermKey || "")}|${String(candidate.sourceDataset || "")}|${String(candidate.userTermId || "")}`))
    .map(candidate => String(candidate.termId || "").trim())
    .filter(Boolean);
}

function getQuizBuilderSourcePreset(){
  const raw = String(document.getElementById("qb-source-preset")?.value || "all").trim().toLowerCase();
  return ["all", "starred", "wrong", "review"].includes(raw) ? raw : "all";
}

function getQuizBuilderTargetCount(){
  const n = Number(document.getElementById("qb-target-count")?.value || 20);
  return Math.max(1, Math.min(200, Number.isFinite(n) ? n : 20));
}

function applyQuizBuilderSourcePreset(candidates, sourcePreset, fromField, toField){
  const preset = String(sourcePreset || "all").trim().toLowerCase();
  if(preset === "starred"){
    return candidates.filter(c => progressStore.isStarred(c.termId));
  }
  if(preset === "wrong"){
    const wrongIds = new Set(getWrongTermIdsForPair(fromField, toField));
    return candidates.filter(c => wrongIds.has(c.termId));
  }
  if(preset === "review"){
    const reviewIds = new Set(getReviewTermIdsForCandidates(candidates));
    return candidates.filter(c => reviewIds.has(c.termId));
  }
  return candidates;
}

function buildQuizBuilderResolvedRows(){
  const fieldQuery = getQuizBuilderFieldQueryFromForm();
  const pair = getQuizBuilderPairKeysFromQuery(fieldQuery);
  const fromField = pair.fromField || (document.getElementById("qb-from")?.value || "english_translation");
  const toField = pair.toField || (document.getElementById("qb-to")?.value || "latin_translation");
  const sourcePreset = getQuizBuilderSourcePreset();
  const targetCount = getQuizBuilderTargetCount();
  const shufflePool = !!document.getElementById("qb-shuffle-pool")?.checked;
  let candidates = (fieldQuery.domainKey && fieldQuery.frontFieldKey && fieldQuery.backFieldKey)
    ? buildQuizCandidatesFromFieldQuery(fieldQuery)
    : buildQuizCandidates(fromField, toField);
  candidates = applyQuizBuilderSourcePreset(candidates, sourcePreset, fromField, toField);
  if(shufflePool) shuffle(candidates);
  const rows = candidates.slice(0, targetCount);
  return {
    fromField,
    toField,
    fieldQuery,
    sourcePreset,
    targetCount,
    shufflePool,
    candidates,
    rows
  };
}

function setQuizBuilderMessage(text){
  const msg = document.getElementById("qb-msg");
  if(msg) msg.textContent = text || "";
}

function renderQuizBuilderSavedList(){
  const sel = document.getElementById("qb-saved-select");
  if(!sel) return;
  const items = readCustomQuizzes().items || [];
  const options = ['<option value="">Select saved quiz</option>']
    .concat(items.map(item => `<option value="${escapeHTML(String(item.quizId || ""))}">${escapeHTML(String(item.name || "Untitled quiz"))}</option>`));
  sel.innerHTML = options.join("");
  if(quizBuilderEditingId){
    sel.value = quizBuilderEditingId;
  }
}

function renderQuizBuilderPreview(){
  const countEl = document.getElementById("qb-preview-count");
  const summaryEl = document.getElementById("qb-preview-summary");
  const listEl = document.getElementById("qb-preview-list");
  if(!countEl && !summaryEl && !listEl) return;
  const resolved = buildQuizBuilderResolvedRows();
  const sourceLabelMap = {
    all: "All matching",
    starred: "Starred",
    wrong: "Wrong terms",
    review: "Review list"
  };
  const typeLabelMap = {
    multiple_choice: "Multiple choice",
    matching: "Matching",
    typing: "Typing"
  };
  const adapter = flashcardsV2State.adapterByKey.get(String(resolved.fieldQuery?.domainKey || ""));
  const scopeBits = [adapter ? localizeDatasetLabel(adapter.key, adapter.label) : "No domain"];
  if(resolved.fieldQuery?.subdivision1) scopeBits.push(formatSubdivisionSelection(resolved.fieldQuery.subdivision1));
  if(resolved.fieldQuery?.subdivision2) scopeBits.push(formatSubdivisionSelection(resolved.fieldQuery.subdivision2));
  const type = String(document.getElementById("qb-type")?.value || "multiple_choice");
  if(countEl){
    countEl.textContent = `${resolved.rows.length} ready now | ${resolved.candidates.length} matching terms`;
  }
  if(summaryEl){
    summaryEl.textContent = `${scopeBits.join(" / ")} | ${sourceLabelMap[resolved.sourcePreset] || "All matching"} | ${typeLabelMap[type] || "Multiple choice"}`;
  }
  if(listEl){
    if(resolved.rows.length === 0){
      listEl.innerHTML = '<div class="muted">No terms match this preset yet.</div>';
    } else {
      listEl.innerHTML = resolved.rows.slice(0, 8).map(row => `
        <div class="quiz-builder-preview-item">
          <strong>${escapeHTML(row.fromTerm || "")}</strong>
          <div class="small">${escapeHTML(row.toTerm || "")}</div>
        </div>
      `).join("");
    }
  }
}

function resetQuizBuilderForm(){
  quizBuilderEditingId = null;
  if(flashcardsV2State.adapters.length){
    quizBuilderDomainKey = flashcardsV2State.adapters[0].key;
  }
  quizBuilderSubdivision1 = "";
  quizBuilderSubdivision2 = "";
  quizBuilderFrontFieldKey = "";
  quizBuilderBackFieldKey = "";
  applyQuizBuilderConfigToForm({
    quizId: "",
    name: "",
    description: "",
    type: "multiple_choice",
    fromField: "",
    toField: "",
    termIds: [],
    filters: { fieldQuery: {}, sourcePreset: "all", targetCount: 20, shufflePool: true }
  });
  setQuizBuilderMessage("");
  renderQuizBuilderSavedList();
  renderQuizBuilderPreview();
}

function refreshQuizBuilderUI(){
  if(!document.getElementById("qb-saved-select")) return;
  renderQuizBuilderDomainUi();
  renderQuizBuilderSavedList();
  renderQuizBuilderPreview();
}

function initQuizBuilderUI(){
  if(!document.getElementById("qb-name")) return;
  const domainsEl = document.getElementById("qb-domains");
  const subdivision1Sel = document.getElementById("qb-subdivision1");
  const subdivision2Sel = document.getElementById("qb-subdivision2");
  const frontFieldSel = document.getElementById("qb-front-field");
  const backFieldSel = document.getElementById("qb-back-field");
  const applyMainQuizSelectors = ()=>{
    const pair = getQuizBuilderPairKeysFromForm();
    const from = pair.fromField;
    const to = pair.toField;
    const type = document.getElementById("qb-type")?.value || "multiple_choice";
    const quizFrom = document.getElementById("quiz-from");
    const quizTo = document.getElementById("quiz-to");
    const quizType = document.getElementById("quiz-type");
    const hasOpt = (sel, val)=> !!sel && [...sel.options].some(opt => opt.value === val);
    if(quizFrom && hasOpt(quizFrom, from)) quizFrom.value = from;
    if(quizTo && hasOpt(quizTo, to)) quizTo.value = to;
    if(quizType) quizType.value = type;
    const qbFrom = document.getElementById("qb-from");
    const qbTo = document.getElementById("qb-to");
    if(qbFrom) qbFrom.value = from;
    if(qbTo) qbTo.value = to;
  };

  ensureFlashcardsV2DataLoaded().then(()=>{
    renderQuizBuilderDomainUi();
    applyMainQuizSelectors();
    renderQuizBuilderPreview();
  });

  if(domainsEl && subdivision1Sel && subdivision2Sel && frontFieldSel && backFieldSel){
    renderQuizBuilderDomainUi();
    domainsEl.addEventListener("change", (event)=>{
      const hit = event.target instanceof HTMLInputElement ? String(event.target.getAttribute("data-qb-domain") || "") : "";
      if(!hit) return;
      quizBuilderDomainKey = hit;
      quizBuilderSubdivision1 = "";
      quizBuilderSubdivision2 = "";
      quizBuilderFrontFieldKey = "";
      quizBuilderBackFieldKey = "";
      renderQuizBuilderDomainUi();
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
    subdivision1Sel.addEventListener("change", ()=>{
      quizBuilderSubdivision1 = String(subdivision1Sel.value || "");
      quizBuilderSubdivision2 = "";
      renderQuizBuilderDomainUi();
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
    subdivision2Sel.addEventListener("change", ()=>{
      quizBuilderSubdivision2 = String(subdivision2Sel.value || "");
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
    frontFieldSel.addEventListener("change", ()=>{
      quizBuilderFrontFieldKey = String(frontFieldSel.value || "");
      if(quizBuilderBackFieldKey === quizBuilderFrontFieldKey){
        const alt = [...backFieldSel.options].map(opt => opt.value).find(v => v !== quizBuilderFrontFieldKey);
        if(alt){
          quizBuilderBackFieldKey = alt;
          backFieldSel.value = alt;
        }
      }
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
    backFieldSel.addEventListener("change", ()=>{
      quizBuilderBackFieldKey = String(backFieldSel.value || "");
      if(quizBuilderBackFieldKey === quizBuilderFrontFieldKey){
        const alt = [...frontFieldSel.options].map(opt => opt.value).find(v => v !== quizBuilderBackFieldKey);
        if(alt){
          quizBuilderFrontFieldKey = alt;
          frontFieldSel.value = alt;
        }
      }
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
  }

  ["qb-type", "qb-source-preset", "qb-target-count", "qb-shuffle-pool"].forEach(id => {
    const el = document.getElementById(id);
    if(!el) return;
    el.addEventListener("change", ()=>{
      applyMainQuizSelectors();
      renderQuizBuilderPreview();
    });
  });

  on("qb-new", "click", ()=> resetQuizBuilderForm());
  on("qb-save", "click", ()=>{
    const cfg = getQuizBuilderConfigFromForm();
    const resolved = buildQuizBuilderResolvedRows();
    if(!cfg.name){
      setQuizBuilderMessage("Quiz name is required.");
      return;
    }
    if(resolved.rows.length === 0){
      setQuizBuilderMessage("No terms match this preset.");
      return;
    }
    const now = new Date().toISOString();
    const store = readCustomQuizzes();
    const idx = store.items.findIndex(item => item && String(item.quizId || "") === String(cfg.quizId || ""));
    const row = {
      quizId: cfg.quizId,
      name: cfg.name,
      description: cfg.description || "",
      type: cfg.type,
      fromField: cfg.fromField,
      toField: cfg.toField,
      termIds: Array.isArray(cfg.termIds) ? cfg.termIds : [],
      filters: cfg.filters || { fieldQuery: {}, sourcePreset: "all", targetCount: 20, shufflePool: true },
      createdAt: idx >= 0 ? store.items[idx].createdAt : now,
      updatedAt: now
    };
    if(idx >= 0) store.items[idx] = row;
    else store.items.unshift(row);
    writeCustomQuizzes(store);
    quizBuilderEditingId = row.quizId;
    setQuizBuilderMessage(`Saved quiz "${row.name}" locally.`);
    renderQuizBuilderSavedList();
  });
  on("qb-load", "click", ()=>{
    const sel = document.getElementById("qb-saved-select");
    const quizId = sel ? sel.value : "";
    if(!quizId){
      setQuizBuilderMessage("Select a saved quiz first.");
      return;
    }
    const store = readCustomQuizzes();
    const hit = store.items.find(item => item && String(item.quizId || "") === String(quizId));
    if(!hit){
      setQuizBuilderMessage("Saved quiz not found.");
      return;
    }
    applyQuizBuilderConfigToForm(hit);
    setQuizBuilderMessage(`Loaded quiz "${hit.name || "Untitled quiz"}".`);
    refreshQuizBuilderUI();
  });
  on("qb-delete", "click", ()=>{
    const sel = document.getElementById("qb-saved-select");
    const quizId = sel ? sel.value : "";
    if(!quizId){
      setQuizBuilderMessage("Select a saved quiz first.");
      return;
    }
    const store = readCustomQuizzes();
    const next = store.items.filter(item => item && String(item.quizId || "") !== String(quizId));
    if(next.length === store.items.length){
      setQuizBuilderMessage("Saved quiz not found.");
      return;
    }
    writeCustomQuizzes({ items: next });
    if(String(quizBuilderEditingId || "") === String(quizId)) quizBuilderEditingId = null;
    setQuizBuilderMessage("Saved quiz deleted.");
    renderQuizBuilderSavedList();
  });
  on("qb-start", "click", ()=>{
    const sel = document.getElementById("qb-saved-select");
    const quizId = sel ? sel.value : "";
    if(!quizId){
      setQuizBuilderMessage("Select a saved quiz first.");
      return;
    }
    const hit = (readCustomQuizzes().items || []).find(item => item && String(item.quizId || "") === String(quizId));
    if(!hit){
      setQuizBuilderMessage("Saved quiz not found.");
      return;
    }
    applyQuizBuilderConfigToForm(hit);
    const resolved = buildQuizBuilderResolvedRows();
    const selectedIds = Array.isArray(hit.termIds) ? hit.termIds.map(x => String(x || "").trim()).filter(Boolean) : [];
    const retryItems = selectedIds.length > 0
      ? resolved.candidates.filter(c => selectedIds.includes(String(c.termId || ""))).slice(0, resolved.targetCount)
      : resolved.rows.slice();
    if(retryItems.length === 0){
      setQuizBuilderMessage("This quiz has no terms available right now.");
      return;
    }
    startQuiz({
      retryItems,
      configOverrides: {
        quizType: hit.type || "multiple_choice",
        fromField: resolved.fromField || hit.fromField || "english_translation",
        toField: resolved.toField || hit.toField || "latin_translation",
        questionCount: Math.min(retryItems.length, Math.max(1, Number((hit.filters && hit.filters.targetCount) || retryItems.length || 10))),
        termIds: retryItems.map(item => item.termId),
        customFilters: null
      }
    });
    setQuizBuilderMessage(`Started quiz "${hit.name || "Untitled quiz"}".`);
  });
  on("qb-export", "click", ()=>{
    const sel = document.getElementById("qb-saved-select");
    const quizId = sel ? sel.value : "";
    if(!quizId){
      setQuizBuilderMessage("Select a saved quiz first.");
      return;
    }
    const hit = (readCustomQuizzes().items || []).find(item => item && String(item.quizId || "") === String(quizId));
    if(!hit){
      setQuizBuilderMessage("Saved quiz not found.");
      return;
    }
    const exported = buildQuizExportDocument(hit);
    const fileName = `quiz_${toFileSafeName(hit.name, "quiz")}_${dateStampYmd()}.mdjlf_quiz.json`;
    saveJsonToFile({ suggestedName: fileName, data: exported })
      .then(()=> setQuizBuilderMessage("Quiz saved to file."))
      .catch((e)=> setQuizBuilderMessage(`Save failed: ${e.message || e}`));
  });
  on("qb-import", "click", async ()=>{
    try{
      const loaded = await loadJsonFromFile();
      if(!loaded) return;
      const cfg = normalizeImportedQuizDoc(loaded.parsed);
      const store = readCustomQuizzes();
      const idx = store.items.findIndex(item => item && String(item.quizId || "") === cfg.quizId);
      if(idx >= 0){
        const overwrite = confirm(`Quiz "${cfg.name}" already exists. Press OK to overwrite, Cancel to duplicate.`);
        if(overwrite){
          store.items[idx] = { ...store.items[idx], ...cfg, updatedAt: new Date().toISOString() };
        } else {
          cfg.quizId = genId("quiz:");
          cfg.createdAt = new Date().toISOString();
          cfg.updatedAt = cfg.createdAt;
          store.items.unshift(cfg);
        }
      } else {
        store.items.unshift(cfg);
      }
      writeCustomQuizzes(store);
      applyQuizBuilderConfigToForm(cfg);
      refreshQuizBuilderUI();
      setQuizBuilderMessage(`Imported quiz "${cfg.name}".`);
    }catch(e){
      setQuizBuilderMessage(`Import failed: ${e.message || e}`);
    }
  });
  refreshQuizBuilderUI();
}

const progressStore = {
  _readProgress(){
    if(isProfileSessionActive()){
      const bucket = getTermProgressBucket(userProfile);
      return { terms: deepClone(bucket.terms || {}) };
    }
    return readJsonLS(QUIZ_PROGRESS_KEY, { terms: {} }) || { terms: {} };
  },
  _writeProgress(data){
    if(isProfileSessionActive()){
      const bucket = getTermProgressBucket(userProfile);
      bucket.terms = deepClone((data && data.terms) || {});
      markProfileDirty();
      return;
    }
    writeJsonLS(QUIZ_PROGRESS_KEY, data || { terms: {} });
  },
  _readSessions(){
    if(isProfileSessionActive()){
      return Array.isArray(userProfile.learning.quiz_sessions) ? deepClone(userProfile.learning.quiz_sessions) : [];
    }
    return readJsonLS(QUIZ_SESSIONS_KEY, []) || [];
  },
  _writeSessions(items){
    if(isProfileSessionActive()){
      userProfile.learning.quiz_sessions = Array.isArray(items) ? deepClone(items) : [];
      markProfileDirty();
      return;
    }
    writeJsonLS(QUIZ_SESSIONS_KEY, Array.isArray(items) ? items : []);
  },
  _pairKey(termId, fromField, toField){
    return `${termId}::${fromField}->${toField}`;
  },
  getTermStats(termId, fromField, toField){
    const shared = loadProgress(getUserStorageKey())[termId];
    if(shared) return shared;
    const data = this._readProgress();
    return data.terms[this._pairKey(termId, fromField, toField)] || { correct: 0, wrong: 0, attempts: 0, starred: false };
  },
  isStarred(termId){
    const data = this._readProgress();
    return Object.entries(data.terms || {}).some(([key, val]) => key.startsWith(`${termId}::`) && !!val.starred);
  },
  getSharedRecord(termId){
    return (loadProgress(getUserStorageKey()) || {})[termId] || {};
  },
  getMastery(termId){
    return getMasteryState(this.getSharedRecord(termId));
  },
  isDifficult(termId){
    return isDifficultStudyRecord(this.getSharedRecord(termId));
  },
  toggleDifficult(termId){
    const userKey = getUserStorageKey();
    const shared = loadProgress(userKey) || {};
    const current = shared[termId] || {};
    shared[termId] = setManualDifficult(current, !current.manualDifficult);
    saveProgress(userKey, shared);
    renderStudyOverview();
    return !!shared[termId].manualDifficult;
  },
  recordAttempt(termId, fromField, toField, isCorrect){
    const userKey = getUserStorageKey();
    const shared = loadProgress(userKey); // migrate old attempts before recording a new one
    shared[termId] = recordStudyEvent(shared[termId], isCorrect ? "quiz-correct" : "quiz-wrong");
    saveProgress(userKey, shared);
    const data = this._readProgress();
    const key = this._pairKey(termId, fromField, toField);
    const row = data.terms[key] || { correct: 0, wrong: 0, attempts: 0, starred: false, termId, fromField, toField, updatedAt: null };
    row.attempts = Number(row.attempts || 0) + 1;
    if(isCorrect) row.correct = Number(row.correct || 0) + 1;
    else row.wrong = Number(row.wrong || 0) + 1;
    row.updatedAt = new Date().toISOString();
    row.last_seen = row.updatedAt;
    data.terms[key] = row;
    this._writeProgress(data);
  },
  getWeakTerms({ limit = 20, fromField, toField } = {}){
    const data = this._readProgress();
    const rows = Object.values(data.terms || {}).filter(row => {
      if(fromField && row.fromField !== fromField) return false;
      if(toField && row.toField !== toField) return false;
      return true;
    });
    rows.sort((a, b)=>{
      const aScore = Number(a.wrong || 0) - Number(a.correct || 0);
      const bScore = Number(b.wrong || 0) - Number(b.correct || 0);
      if(aScore !== bScore) return bScore - aScore;
      return Number(b.wrong || 0) - Number(a.wrong || 0);
    });
    return rows.slice(0, Math.max(0, Number(limit) || 0));
  },
  toggleStar(termId){
    const data = this._readProgress();
    const keys = Object.keys(data.terms || {}).filter(key => key.startsWith(`${termId}::`));
    if(keys.length === 0){
      const synthetic = `${termId}::english_translation->latin_translation`;
      data.terms[synthetic] = { correct: 0, wrong: 0, attempts: 0, starred: true, termId, fromField: "english_translation", toField: "latin_translation", updatedAt: new Date().toISOString() };
      this._writeProgress(data);
      markStarredTermState(termId);
      return true;
    }
    const nextStarred = !keys.every(key => !!data.terms[key].starred);
    keys.forEach(key => { data.terms[key].starred = nextStarred; });
    this._writeProgress(data);
    if(nextStarred) markStarredTermState(termId);
    return nextStarred;
  },
  recordSession(summary){
    const sessions = this._readSessions();
    sessions.unshift(summary);
    this._writeSessions(sessions.slice(0, QUIZ_MAX_SESSIONS));
  }
};

function makeBaseTermId(row, fromValue, toValue){
  const dataset = String(row.__dataset || "base");
  const idPart = String(row.id || row.ID || "").trim();
  if(idPart) return `${dataset}:${idPart}`;
  return `${dataset}:${String(fromValue || "").trim()}|${String(toValue || "").trim()}`;
}

function pickFirstNonEmptyField(row, fieldNames){
  for(const fieldName of fieldNames || []){
    const value = String((row && row[fieldName]) || "").trim();
    if(value) return value;
  }
  return "";
}

function getEquivalentLanguageValue(row, canonicalField){
  const aliases = LANGUAGE_FIELD_EQUIVALENTS[canonicalField] || [canonicalField];
  return pickFirstNonEmptyField(row, aliases);
}

function buildCategoryText(row, fallback){
  const direct = String((row && row.category) || "").trim();
  if(direct) return direct;
  const sourceLabel = String((row && row.__sourceLabel) || "").trim();
  if(sourceLabel) return sourceLabel;
  const datasetLabel = String((row && row.__datasetLabel) || "").trim();
  if(datasetLabel) return datasetLabel;
  return String(fallback || "").trim();
}

function hasAnyDefinition(row){
  if(!row) return false;
  const fields = [
    "english_definition",
    "german_definition",
    "slovak_definition",
    "english_description",
    "german_description",
    "slovak_description",
    "notes"
  ];
  return fields.some(f => String(row[f] || "").trim().length > 0);
}

function getStudyExplanation(row, adapter = null, excludedFieldKeys = []){
  if(!row) return "";
  const excluded = new Set((excludedFieldKeys || []).map(String));
  const preferred = ["notes", "definition", "mechanism", "clinical_use", "oina_summary"];
  if(adapter && adapter.fieldByKey){
    for(const key of preferred){
      if(excluded.has(key)) continue;
      const field = adapter.fieldByKey.get(key);
      const value = field ? String(field.getValue(row) || "").trim() : "";
      if(value) return value;
    }
  }
  for(const key of ["english_definition", "slovak_definition", "german_definition", "english_description", "notes", "summary", "mechanism"]){
    const value = String(row[key] || "").trim();
    if(value) return value;
  }
  return "";
}

function buildQuizCandidates(fromField, toField){
  const fromPair = parseDomainFieldPairKey(fromField);
  const toPair = parseDomainFieldPairKey(toField);
  if(fromPair && toPair && fromPair.domainKey && fromPair.domainKey === toPair.domainKey && flashcardsV2State.loaded){
    const adapter = flashcardsV2State.adapterByKey.get(fromPair.domainKey);
    if(!adapter) return [];
    const frontField = adapter.fieldByKey.get(fromPair.fieldKey);
    const backField = adapter.fieldByKey.get(toPair.fieldKey);
    if(!frontField || !backField) return [];
    const subQuery = {
      subdivision1: normalizeSubdivisionSelection(quizGeneratorSubdivision1),
      subdivision2: normalizeSubdivisionSelection(quizGeneratorSubdivision2),
      subdivision3: normalizeSubdivisionSelection(quizGeneratorSubdivision3)
    };
    const candidates = [];
    for(const row of flashcardsV2State.allTerms){
      if(!row || String(row._domain || "") !== fromPair.domainKey) continue;
      if(!matchesFlashcardsSubdivision(row, adapter, subQuery)) continue;
      const fromTerm = String(frontField.getValue(row) || "").trim();
      const toTerm = String(backField.getValue(row) || "").trim();
      if(!fromTerm || !toTerm || fromTerm === toTerm) continue;
      const termId = String(row._id || "");
      candidates.push({
        termId,
        fromTerm,
        toTerm,
        sourceType: "base",
        sourceDataset: fromPair.domainKey,
        category: row._studyCategory || adapter.label || fromPair.domainKey,
        hasDefinition: hasAnyDefinition(row),
        baseTermKey: termId,
        userTermId: null
      });
    }
    return candidates;
  }

  const fromUser = mapUserFieldFromBase(fromField);
  const toUser = mapUserFieldFromBase(toField);
  const candidates = [];

  for(const row of medicalTerms){
    const fromTerm = getEquivalentLanguageValue(row, fromField);
    const toTerm = getEquivalentLanguageValue(row, toField);
    if(!fromTerm || !toTerm) continue;
    const termId = makeBaseTermId(row, fromTerm, toTerm);
    candidates.push({
      termId,
      fromTerm,
      toTerm,
      sourceType: "base",
      sourceDataset: row.__dataset || "",
      category: buildCategoryText(row, row.__dataset || ""),
      hasDefinition: hasAnyDefinition(row),
      baseTermKey: termId,
      userTermId: null,
      explanation: getStudyExplanation(row)
    });
  }

  for(const row of getLocalTerms()){
    const fromTerm = String(row && row[fromUser] || "").trim();
    const toTerm = String(row && row[toUser] || "").trim();
    if(!fromTerm || !toTerm) continue;
    const idPart = String((row && row.id) || "").trim() || `${fromTerm}|${toTerm}`;
    const termId = `user:${idPart}`;
    candidates.push({
      termId,
      fromTerm,
      toTerm,
      sourceType: "user",
      sourceDataset: "manual_entry",
      category: "manual_entry",
      hasDefinition: String((row && row.notes) || "").trim().length > 0,
      baseTermKey: null,
      userTermId: row && row.id ? row.id : null,
      explanation: String((row && row.notes) || "").trim()
    });
  }
  return candidates;
}

function resolveQuizCandidatesForSession({
  fromField,
  toField,
  filters = {},
  retryItems = null,
  termIds = null,
  customFilters = null
} = {}){
  const savedSub1 = normalizeSubdivisionSelection(quizGeneratorSubdivision1);
  const savedSub2 = normalizeSubdivisionSelection(quizGeneratorSubdivision2);
  const savedSub3 = normalizeSubdivisionSelection(quizGeneratorSubdivision3);
  if(filters && typeof filters === "object"){
    if(Object.prototype.hasOwnProperty.call(filters, "subdivision1")) quizGeneratorSubdivision1 = normalizeSubdivisionSelection(filters.subdivision1);
    if(Object.prototype.hasOwnProperty.call(filters, "subdivision2")) quizGeneratorSubdivision2 = normalizeSubdivisionSelection(filters.subdivision2);
    if(Object.prototype.hasOwnProperty.call(filters, "subdivision3")) quizGeneratorSubdivision3 = normalizeSubdivisionSelection(filters.subdivision3);
  }
  let candidates = Array.isArray(retryItems) ? retryItems.slice() : buildQuizCandidates(fromField, toField);
  quizGeneratorSubdivision1 = savedSub1;
  quizGeneratorSubdivision2 = savedSub2;
  quizGeneratorSubdivision3 = savedSub3;

  if(Array.isArray(termIds) && termIds.length > 0){
    const wanted = new Set(termIds.map(v => String(v || "").trim()).filter(Boolean));
    candidates = candidates.filter(candidate => wanted.has(String(candidate.termId || "").trim()));
  }
  if(customFilters){
    const include = (customFilters.includeCategories || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean);
    const exclude = (customFilters.excludeCategories || []).map(v => String(v || "").trim().toLowerCase()).filter(Boolean);
    const onlyWithDefinitions = !!customFilters.onlyWithDefinitions;
    candidates = candidates.filter(candidate => {
      const categoryText = String(candidate.category || "").toLowerCase();
      if(include.length > 0 && !include.some(value => categoryText.includes(value))) return false;
      if(exclude.length > 0 && exclude.some(value => categoryText.includes(value))) return false;
      if(onlyWithDefinitions && !candidate.hasDefinition) return false;
      return true;
    });
  }
  if(filters.onlyStarred){
    candidates = candidates.filter(candidate => progressStore.isStarred(candidate.termId));
  }
  const source = String(filters.source || "all");
  if(source === "saved"){
    const ids = getSavedStudyIds();
    candidates = candidates.filter(candidate => ids.has(candidate.termId));
  } else if(source === "wrong" || source === "difficult"){
    const progress = loadProgress(getUserStorageKey());
    candidates = candidates.filter(candidate => {
      const row = progress[candidate.termId];
      return row && (source === "wrong" ? Number(row.wrong || 0) > 0 : isDifficultStudyRecord(row));
    });
  }
  return candidates.filter(candidate => candidate.fromTerm && candidate.toTerm);
}

function getSavedStudyIds(){
  const ids = new Set(getLocalReview().flatMap(row => [row.base_term_key, row.user_term_id && `user:${row.user_term_id}`]).filter(Boolean).map(String));
  getLocalTerms().forEach(row => { if(row.id) ids.add(`user:${row.id}`); });
  getFlashcardCustomCards().forEach(card => { if(card.id) ids.add(`customcard:${card.id}`); });
  return ids;
}

function renderStudyOverview(){
  const progress = loadProgress(getUserStorageKey());
  const rows = Object.entries(progress).filter(([key, value]) => key !== "__quizV1Imported" && value && typeof value === "object").map(([, value]) => value);
  const due = rows.filter(row => isStudyDue(row)).length;
  const difficult = rows.filter(row => isDifficultStudyRecord(row)).length;
  const recent = rows.filter(row => row.wrong && row.lastSeen && Date.now() - Date.parse(row.lastSeen) < 7 * 86400000).length;
  const sessions = progressStore._readSessions();
  const total = sessions.reduce((sum, session) => sum + Number(session.total || 0), 0);
  const correct = sessions.reduce((sum, session) => sum + Number(session.score || 0), 0);
  const entries = [[tOr('study_due', 'Due'), due], [tOr('study_difficult_terms', 'Difficult terms'), difficult], [tOr('study_recent_mistakes', 'Recent mistakes'), recent], [tOr('study_saved', 'Saved'), getSavedStudyIds().size], [tOr('study_quiz_accuracy', 'Quiz accuracy'), total ? `${Math.round(100 * correct / total)}%` : "—"]];
  for(const id of ["quiz-study-overview", "flashcards-study-overview"]){
    const el = document.getElementById(id);
    if(el) el.innerHTML = entries.map(([label, value]) => `<span><strong>${escapeHTML(value)}</strong> ${escapeHTML(label)}</span>`).join("");
  }
}

function renderQuizHistory(){
  const root = document.getElementById('quiz-history-list');
  if(!root) return;
  const sessions = progressStore._readSessions().slice(0, 5);
  if(!sessions.length){
    root.innerHTML = `<div class="study-history-empty">${escapeHTML(tOr('study_no_quiz_history', 'No quiz sessions yet. Your recent results will appear here.'))}</div>`;
    return;
  }
  root.innerHTML = sessions.map(session => {
    const total = Math.max(1, Number(session.total || 0));
    const score = Number(session.score || 0);
    const pct = Math.round(100 * score / total);
    const date = session.finishedAt ? new Date(session.finishedAt) : null;
    const dateText = date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : '';
    const mode = session.settings?.filters?.sessionMode === 'exam' ? tOr('exam_mode', 'Exam mode') : tOr('study_mode', 'Study mode');
    return `<div class="study-history-item"><div><strong>${score}/${total}</strong><span>${escapeHTML(mode)}${dateText ? ` · ${escapeHTML(dateText)}` : ''}</span></div><b>${pct}%</b></div>`;
  }).join('');
}

let quizStudySnapshot = null;
let quizLastFocusKey = '';
const quizEngine = createQuizEngine({
  onTick: (quizState)=>{
    if(quizState.finished) renderQuizUI();
    else renderQuizStats(quizState);
  },
  getTermStats: (termId, fromField, toField)=>quizStudySnapshot?.[termId] || progressStore.getTermStats(termId, fromField, toField),
  recordAttempt: (termId, fromField, toField, isCorrect)=>progressStore.recordAttempt(termId, fromField, toField, isCorrect),
  recordSession: (summary)=>progressStore.recordSession(summary),
  appendWrongTermsLog,
  persistSession: ()=>saveUserProfileNow("quiz_end")
});

function quizAccuracyPct(quizState){
  if(!quizState || !quizState.answered) return 0;
  return Math.round((quizState.score / quizState.answered) * 100);
}

function renderQuizStats(quizState){
  const scoreEl = document.getElementById('quiz-score');
  const statsEl = document.getElementById('quiz-stats');
  const examMode = !!(quizState?.active && quizState?.settings?.filters?.sessionMode === 'exam');
  if(scoreEl){
    const total = quizState && quizState.settings ? quizState.settings.questionCount : 0;
    scoreEl.textContent = examMode
      ? `${tOr('exam_mode', 'Exam mode')} · ${quizState.answered || 0}/${total}`
      : `${t('score') || 'Score'}: ${(quizState && quizState.score) || 0} / ${total}`;
  }
  if(statsEl){
    const timerText = (quizState && quizState.timeLeftSeconds != null)
      ? `${tOr('quiz_time', 'Time')}: ${quizState.timeLeftSeconds}s`
      : '';
    if(examMode){
      statsEl.textContent = timerText || tOr('exam_mode_hidden_results', 'Results stay hidden until the end.');
    } else {
      const streak = (quizState && quizState.streak) || 0;
      const acc = quizAccuracyPct(quizState);
      statsEl.textContent = `${tOr('quiz_streak', 'Streak')}: ${streak} | ${tOr('quiz_accuracy', 'Accuracy')}: ${acc}%${timerText ? ` | ${timerText}` : ''}`;
    }
  }
}

function renderQuizSummary(quizState){
  const area = document.getElementById('quiz-area');
  if(!area) return;
  const wrong = (quizState && quizState.wrongAnswers) || [];
  const wrongHtml = wrong.length === 0
    ? `<div class="muted">${escapeHTML(tOr('study_no_incorrect', 'No incorrect answers in this session.'))}</div>`
    : wrong.map(item => {
      const isTrueFalse = item.questionType === 'true_false';
      const prompt = isTrueFalse && item.proposedToTerm
        ? `${item.fromTerm || ''} → ${item.proposedToTerm}`
        : item.fromTerm || '';
      const correctValue = isTrueFalse
        ? (item.correctBoolean ? tOr('true', 'True') : tOr('false', 'False'))
        : item.correctToTerm || '';
      return `
      <div class="quiz-wrong-item">
        <div><strong>${escapeHTML(prompt)}</strong></div>
        <div class="small">${escapeHTML(tOr('correct', 'Correct'))}: ${escapeHTML(correctValue)}</div>
        ${isTrueFalse ? `<div class="small">${escapeHTML(tOr('study_answer', 'Answer'))}: ${escapeHTML(item.correctToTerm || '')}</div>` : ''}
        <div class="small">${escapeHTML(tOr('quiz_chosen_label', 'Chosen'))}: ${escapeHTML(item.userChosen || '')}</div>
        ${item.explanation ? `<div class="study-answer-explanation">${escapeHTML(item.explanation)}</div>` : ''}
      </div>`;
    }).join('');
  const skippedHtml = (quizState.skippedAnswers || []).map(item => `
    <div class="quiz-wrong-item"><strong>${escapeHTML(item.fromTerm || '')}</strong><div class="small">${escapeHTML(tOr('study_answer', 'Answer'))}: ${escapeHTML(item.correctToTerm || '')}</div></div>
  `).join('');

  area.innerHTML = `
    <div class="quiz-summary">
      <div class="study-result-mode">${escapeHTML(quizState.settings?.filters?.sessionMode === 'exam' ? tOr('exam_mode', 'Exam mode') : tOr('study_mode', 'Study mode'))}</div>
      <h3>${escapeHTML(tOr('quiz_summary_title', 'Quiz summary'))}</h3>
      <div class="study-result-score">${quizState.score} / ${(quizState.settings && quizState.settings.questionCount) || quizState.questions.length} <span>${Math.round(100 * quizState.score / Math.max(1, quizState.settings?.questionCount || quizState.questions.length))}%</span></div>
      <div class="study-result-stats"><span>${escapeHTML(tOr('correct', 'Correct'))} <strong>${quizState.score}</strong></span><span>${escapeHTML(tOr('study_incorrect', 'Incorrect'))} <strong>${wrong.length}</strong></span><span>${escapeHTML(tOr('study_skipped', 'Skipped'))} <strong>${quizState.skipped || 0}</strong></span><span>${escapeHTML(tOr('study_unanswered', 'Unanswered'))} <strong>${Math.max(0, (quizState.settings?.questionCount || quizState.questions.length) - quizState.answered - (quizState.skipped || 0))}</strong></span></div>
      <h4>${escapeHTML(tOr('study_revisit', 'Questions to revisit'))}</h4>
      <div class="quiz-wrong-list">${wrongHtml}</div>
      ${skippedHtml ? `<h4>${escapeHTML(tOr('study_skipped_questions', 'Skipped questions'))}</h4><div class="quiz-wrong-list">${skippedHtml}</div>` : ''}
      <div class="row">
        <button type="button" id="quiz-retry-wrong"${wrong.length ? '' : ' disabled'}>${escapeHTML(tOr('quiz_retry_wrong_terms', 'Retry wrong terms'))}</button>
        <button type="button" id="quiz-add-wrong-review"${wrong.length ? '' : ' disabled'}>${escapeHTML(tOr('quiz_add_wrong_review', 'Add wrong terms to review list'))}</button>
        <button type="button" id="quiz-review-flashcards"${wrong.length ? '' : ' disabled'}>${escapeHTML(tOr('study_review_as_flashcards', 'Review as flashcards'))}</button>
        <button type="button" id="quiz-new-session" class="secondary">${escapeHTML(tOr('study_start_another', 'Start another quiz'))}</button>
      </div>
    </div>
  `;

  const retryBtn = document.getElementById('quiz-retry-wrong');
  if(retryBtn){
    retryBtn.addEventListener('click', retryFinishedMistakes);
  }

  const reviewBtn = document.getElementById('quiz-add-wrong-review');
  if(reviewBtn){
    reviewBtn.addEventListener('click', addWrongTermsToReviewList);
  }
  document.getElementById('quiz-new-session')?.addEventListener('click', ()=> setQuizSetupCollapsed(false));
  document.getElementById('quiz-review-flashcards')?.addEventListener('click', reviewFinishedMistakesAsFlashcards);
}

function retryFinishedMistakes(){
  const previous = quizLastFinishedState;
  if(!previous?.wrongAnswers?.length) return;
  const seen = new Set();
  const retryItems = previous.wrongAnswers.filter(item => {
    const key = `${item.termId}::${item.fromTerm}`;
    if(seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(item => ({ ...item, toTerm: item.correctToTerm }));
  const uniqueAnswers = new Set(retryItems.map(item => item.toTerm.toLocaleLowerCase())).size;
  startQuiz({ retryItems, configOverrides: {
    fromField: previous.fromField, toField: previous.toField,
    questionCount: retryItems.length,
    quizType: uniqueAnswers < 2 ? 'typing' : previous.quizType === 'matching' ? 'typing' : previous.quizType,
    filters: { source: 'all', onlyStarred: false, useTimer: false, timerSeconds: 0 }
  }});
}

async function reviewFinishedMistakesAsFlashcards(){
  const previous = quizLastFinishedState;
  if(!previous?.wrongAnswers?.length) return;
  await ensureFlashcardsV2DataLoaded();
  const seen = new Set();
  const deck = previous.wrongAnswers.filter(item => {
    const key = `${item.termId}::${item.fromTerm}`;
    if(seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(item => ({
    termId: item.termId, domain: item.sourceDataset || '',
    front: item.fromTerm, back: item.correctToTerm,
    frontSecondary: '', backSecondary: '', meta: {}
  }));
  const from = parseDomainFieldPairKey(previous.fromField);
  const to = parseDomainFieldPairKey(previous.toField);
  if(from && to && from.domainKey === to.domainKey){
    flashcardsV2State.query.domains = [from.domainKey];
    flashcardsV2State.query.frontFieldKey = from.fieldKey;
    flashcardsV2State.query.backFieldKey = to.fieldKey;
  }
  showScreen('screen-flashcards');
  startFlashcardsSession(deck);
  setFlashcardsBuilderCollapsed(true);
}

function quizRequiresDoubleConfirm(quizState){
  return !!(quizState && quizState.settings && quizState.settings.filters && quizState.settings.filters.doubleConfirm);
}

function handleMultipleChoiceSelection(question, optionId){
  if(!question || !optionId || question.answered) return;
  const quizState = quizEngine.getQuizState();
  if(!quizRequiresDoubleConfirm(quizState)){
    const res = quizEngine.answerQuestion(question.id, optionId);
    if(res.ok) renderQuizUI();
    return;
  }

  if(String(question.pendingOptionId || "") !== String(optionId)){
    question.pendingOptionId = String(optionId);
    renderQuizUI();
    return;
  }

  const res = quizEngine.answerQuestion(question.id, optionId);
  if(res.ok) renderQuizUI();
}

function renderQuizQuestion(quizState){
  const area = document.getElementById('quiz-area');
  if(!area) return;
  const q = quizState.currentQuestion;
  if(!q){
    area.textContent = tOr('quiz_complete', 'Quiz complete.');
    return;
  }
  const examMode = quizState.settings?.filters?.sessionMode === 'exam';
  if(q.type === "matching"){
    const letterForIndex = (index)=>{
      const code = 65 + index;
      return code <= 90 ? String.fromCharCode(code) : String(index + 1);
    };
    const choiceLetterMap = new Map(q.choices.map((choice, index) => [choice, letterForIndex(index)]));
    const activePairId = String(q.activePairId || (q.pairs[0] && q.pairs[0].pairId) || "");
    const promptListHtml = q.pairs.map((pair, idx)=>{
      const selectedLetter = pair.selectedToTerm ? (choiceLetterMap.get(pair.selectedToTerm) || "") : "";
      const wrongWithCorrect = `${tOr('wrong', 'Wrong')} (${tOr('correct', 'Correct')}: ${choiceLetterMap.get(pair.correctToTerm) || "?"})`;
      const status = !q.answered || examMode ? "" : (pair.isCorrect
        ? `<span class="quiz-feedback ok">${escapeHTML(tOr('correct', 'Correct'))}</span>`
        : `<span class="quiz-feedback bad">${escapeHTML(wrongWithCorrect)}</span>`);
      const classes = [
        "quiz-matching-reference-button",
        activePairId === String(pair.pairId) && !q.answered ? "is-active" : "",
        q.answered && !examMode && pair.isCorrect ? "quiz-correct" : "",
        q.answered && !examMode && !pair.isCorrect ? "quiz-wrong" : ""
      ].filter(Boolean).join(" ");
      return `
        <button type="button" class="${classes}" data-match-pair-select="${escapeHTML(pair.pairId)}" ${q.answered ? 'disabled' : ''}>
          <span class="quiz-matching-reference-main">
            <strong>${idx + 1}.</strong>
            <span>${escapeHTML(pair.fromTerm)}</span>
          </span>
          <span class="quiz-matching-reference-meta">
            ${selectedLetter
              ? `${escapeHTML(tOr('quiz_selected_answer', 'Selected'))}: ${escapeHTML(selectedLetter)}`
              : escapeHTML(tOr('quiz_select_answer', 'Select answer'))}
          </span>
          ${status}
        </button>
      `;
    }).join("");
    const answerListHtml = q.choices.map((choice, index)=>{
      const letter = letterForIndex(index);
      const assignedPair = q.pairs.find(pair => pair.selectedToTerm === choice);
      const assignedNumber = assignedPair ? String(q.pairs.indexOf(assignedPair) + 1) : "";
      const isCorrectTarget = q.answered && q.pairs.some(pair => pair.correctToTerm === choice);
      const classes = [
        "quiz-matching-reference-button",
        assignedPair && !q.answered ? "quiz-pending" : "",
        q.answered && !examMode && assignedPair && assignedPair.correctToTerm === choice ? "quiz-correct" : "",
        q.answered && !examMode && assignedPair && assignedPair.correctToTerm !== choice ? "quiz-wrong" : "",
        q.answered && !examMode && !assignedPair && isCorrectTarget ? "quiz-neutral" : ""
      ].filter(Boolean).join(" ");
      return `
        <button type="button" class="${classes}" data-match-choice-pick="${escapeHTML(choice)}" ${q.answered ? 'disabled' : ''}>
          <span class="quiz-matching-reference-main">
            <strong>${escapeHTML(letter)}.</strong>
            <span>${escapeHTML(choice)}</span>
          </span>
          <span class="quiz-matching-reference-meta">
            ${assignedNumber
              ? `${escapeHTML(tOr('quiz_assigned_to', 'Assigned to'))}: ${escapeHTML(assignedNumber)}`
              : escapeHTML(tOr('quiz_click_to_assign', 'Click to assign'))}
          </span>
        </button>
      `;
    }).join("");

    area.innerHTML = `
      <div class="quiz-question ${q.answered ? 'quiz-answered' : ''}" data-question-id="${escapeHTML(q.id)}">
        <div class="quiz-question-title">${escapeHTML(tOr('quiz_match_terms', 'Match terms'))} (${q.pairs.length} ${escapeHTML(tOr('quiz_pairs', 'pairs'))})</div>
        <div class="quiz-matching-reference-grid">
          <div class="quiz-matching-reference">
            <div class="quiz-matching-side-title">${escapeHTML(tOr('quiz_match_prompts', 'Numbered prompts'))}</div>
            <div class="quiz-matching-reference-list">${promptListHtml}</div>
          </div>
          <div class="quiz-matching-reference">
            <div class="quiz-matching-side-title">${escapeHTML(tOr('quiz_match_answers', 'Lettered answers'))}</div>
            <div class="quiz-matching-reference-list">${answerListHtml}</div>
          </div>
        </div>
        ${q.answered ? '' : `<div class="quiz-shortcuts">${escapeHTML(tOr('quiz_matching_pick_hint', 'Click one prompt on the left, then one answer on the right to assign them.'))}</div>`}
        <div class="row">
          ${q.answered
            ? `<button type="button" id="quiz-next-question" class="primary">${escapeHTML(tOr('quiz_finish', 'Finish'))}</button>`
            : `<button type="button" id="quiz-submit-matching" class="primary">${escapeHTML(tOr('quiz_submit_matching', 'Submit matching'))}</button>`}
        </div>
      </div>
    `;

    const submitBtn = document.getElementById('quiz-submit-matching');
    area.querySelectorAll('[data-match-pair-select]').forEach(btn => {
      btn.addEventListener('click', ()=>{
        q.activePairId = btn.getAttribute('data-match-pair-select') || '';
        renderQuizUI();
      });
    });
    area.querySelectorAll('[data-match-choice-pick]').forEach(btn => {
      btn.addEventListener('click', ()=>{
        const choice = btn.getAttribute('data-match-choice-pick') || '';
        const pair = q.pairs.find(item => String(item.pairId) === String(q.activePairId || activePairId));
        if(!pair) return;
        q.pairs.forEach(item => {
          if(item.selectedToTerm === choice) item.selectedToTerm = "";
        });
        pair.selectedToTerm = choice;
        q.activePairId = pair.pairId;
        renderQuizUI();
      });
    });
    if(submitBtn){
      submitBtn.addEventListener('click', ()=>{
        const answers = {};
        q.pairs.forEach(pair => { answers[pair.pairId] = pair.selectedToTerm || ""; });
        const res = quizEngine.submitMatching(q.id, answers);
        if(res.ok) renderQuizUI();
      });
    }
    const nextBtn = document.getElementById('quiz-next-question');
    if(nextBtn){
      nextBtn.addEventListener('click', ()=>{
        quizEngine.nextQuestion();
        renderQuizUI();
      });
    }
    return;
  }

  const isStarred = progressStore.isStarred(q.termId);
  const difficultRecord = progressStore.getSharedRecord(q.termId);
  const manuallyDifficult = !!difficultRecord.manualDifficult;
  const feedback = !q.answered || examMode ? '' : (q.skipped
    ? `<div class="quiz-feedback">${escapeHTML(tOr('study_skipped', 'Skipped'))}. ${escapeHTML(tOr('quiz_correct_answer', 'Correct answer'))}: ${escapeHTML(q.correctToTerm)}</div>`
    : q.isCorrect
    ? `<div class="quiz-feedback ok">${escapeHTML(tOr('correct', 'Correct'))}</div>`
    : `<div class="quiz-feedback bad">${escapeHTML(tOr('wrong', 'Wrong'))}. ${escapeHTML(tOr('quiz_correct_answer', 'Correct answer'))}: ${escapeHTML(q.correctToTerm)}</div>`);
  const explanationHtml = q.answered && !examMode && q.explanation
    ? `<div class="study-answer-explanation"><strong>${escapeHTML(tOr('study_explanation', 'Explanation'))}</strong>${escapeHTML(q.explanation)}</div>`
    : '';
  const questionActions = `<div class="study-question-actions"><button type="button" id="quiz-toggle-star" class="secondary">${isStarred ? escapeHTML(tOr('quiz_unstar', 'Unstar')) : escapeHTML(tOr('quiz_star', 'Star'))}</button><button type="button" id="quiz-toggle-difficult" class="secondary ${manuallyDifficult ? 'is-active' : ''}">${manuallyDifficult ? escapeHTML(tOr('study_unmark_difficult', 'Unmark difficult')) : escapeHTML(tOr('study_mark_difficult', 'Mark difficult'))}</button></div>`;

  if(q.type === "typing"){
    area.innerHTML = `
      <div class="quiz-question ${q.answered ? 'quiz-answered' : ''}" data-question-id="${escapeHTML(q.id)}">
        <div class="quiz-question-head">
          <div><div class="study-question-context">${escapeHTML(q.category || q.sourceDataset || '')}</div><div class="quiz-question-title">${escapeHTML(q.fromTerm)}</div></div>
          ${questionActions}
        </div>
        ${feedback}
        ${explanationHtml}
        <div class="row">
          <input id="quiz-typing-answer" placeholder="${escapeHTML(tOr('quiz_type_answer_placeholder', 'Type answer'))}" value="${escapeHTML(q.typedAnswer || '')}" ${q.answered ? 'disabled' : ''} />
          ${q.answered ? '' : `<button type="button" id="quiz-submit-typing" class="primary">${escapeHTML(tOr('quiz_submit', 'Submit'))}</button>`}
        </div>
        <div class="quiz-shortcuts">${escapeHTML(tOr('quiz_shortcuts_typing', 'Press Enter to submit, then Enter for next question.'))}</div>
        ${q.answered ? `<div class="row"><button type="button" id="quiz-next-question" class="primary">${escapeHTML(tOr('quiz_next_question', 'Next question'))}</button></div>` : ''}
      </div>
    `;

    const submitBtn = document.getElementById('quiz-submit-typing');
    if(submitBtn){
      submitBtn.addEventListener('click', ()=>{
        const answer = document.getElementById('quiz-typing-answer')?.value || '';
        const res = quizEngine.answerQuestion(q.id, answer);
        if(res.ok) renderQuizUI();
      });
    }
    const input = document.getElementById('quiz-typing-answer');
    if(input && !q.answered){
      input.addEventListener('keydown', (ev)=>{
        if(ev.key === 'Enter'){
          ev.preventDefault();
          const res = quizEngine.answerQuestion(q.id, input.value || '');
          if(res.ok) renderQuizUI();
        }
      });
    }
  } else {
    const requireDoubleConfirm = q.type === 'true_false' ? false : quizRequiresDoubleConfirm(quizState);
    const pendingOptionId = String(q.pendingOptionId || "");
    const optionsHtml = q.options.map((option, index)=>{
      let cls = "";
      const correctOptionId = q.type === 'true_false' ? (q.correctBoolean ? 'true' : 'false') : null;
      if(q.answered && !examMode){
        if(q.type === 'true_false'){
          if(option.id === correctOptionId) cls = "quiz-correct";
          else if(option.id === q.selectedOptionId) cls = "quiz-wrong";
          else cls = "quiz-neutral";
        } else if(option.text === q.correctToTerm) cls = "quiz-correct";
        else if(option.id === q.selectedOptionId) cls = "quiz-wrong";
        else cls = "quiz-neutral";
      } else if(!q.answered && requireDoubleConfirm && option.id === pendingOptionId){
        cls = "quiz-pending";
      }
      const label = q.type === 'true_false'
        ? (option.id === 'true' ? tOr('true', 'True') : tOr('false', 'False'))
        : option.text;
      return `<button type="button" data-option-id="${escapeHTML(option.id)}" class="${cls}" ${q.answered ? 'disabled' : ''}>${index + 1}. ${escapeHTML(label)}</button>`;
    }).join("");
    const pendingHint = (!q.answered && requireDoubleConfirm && pendingOptionId)
      ? `<div class="quiz-feedback">${escapeHTML(tOr('quiz_double_confirm_pending', 'Answer selected. Tap the same option again to confirm.'))}</div>`
      : '';
    const shortcuts = q.type === 'true_false'
      ? tOr('study_true_false_shortcuts', 'Keys 1–2 answer True or False. Press Enter for next question.')
      : requireDoubleConfirm
        ? tOr('quiz_shortcuts_double_confirm', 'Keys 1-6 select options (press the same key again to confirm). Press Enter for next question.')
        : tOr('quiz_shortcuts_standard', 'Keys 1-6 select an option. Press Enter for next question.');

    area.innerHTML = `
      <div class="quiz-question ${q.answered ? 'quiz-answered' : ''}" data-question-id="${escapeHTML(q.id)}">
        <div class="quiz-question-head">
          <div><div class="study-question-context">${escapeHTML(q.category || q.sourceDataset || '')}</div>${q.type === 'true_false'
            ? `<div class="quiz-question-title">${escapeHTML(tOr('study_true_false_prompt', 'Is this pairing correct?'))}</div><div class="quiz-tf-statement"><strong>${escapeHTML(q.fromTerm)}</strong><span aria-hidden="true">→</span><strong>${escapeHTML(q.proposedToTerm || '')}</strong></div>`
            : `<div class="quiz-question-title">${escapeHTML(q.fromTerm)}</div>`}</div>
          ${questionActions}
        </div>
        ${feedback}
        ${explanationHtml}
        ${pendingHint}
        <div class="choices">${optionsHtml}</div>
        <div class="quiz-shortcuts">${escapeHTML(shortcuts)}</div>
        ${q.answered ? `<div class="row"><button type="button" id="quiz-next-question" class="primary">${escapeHTML(tOr('quiz_next_question', 'Next question'))}</button></div>` : ''}
      </div>
    `;

    const optionButtons = area.querySelectorAll('[data-option-id]');
    optionButtons.forEach(btn => {
      btn.addEventListener('click', ()=>{
        const optionId = btn.getAttribute('data-option-id');
        handleMultipleChoiceSelection(q, optionId);
      });
    });
  }

  const starBtn = document.getElementById('quiz-toggle-star');
  if(starBtn){
    starBtn.addEventListener('click', ()=>{
      progressStore.toggleStar(q.termId);
      renderQuizUI();
    });
  }
  const difficultBtn = document.getElementById('quiz-toggle-difficult');
  if(difficultBtn){
    difficultBtn.addEventListener('click', ()=>{
      progressStore.toggleDifficult(q.termId);
      renderQuizUI();
    });
  }

  const nextBtn = document.getElementById('quiz-next-question');
  if(nextBtn){
    nextBtn.addEventListener('click', ()=>{
      quizEngine.nextQuestion();
      renderQuizUI();
    });
  }
}

function renderQuizUI(){
  const quizState = quizEngine.getQuizState();
  document.getElementById('screen-quiz')?.classList.toggle('quiz-results', !!quizState.finished);
  const position = document.getElementById('quiz-position');
  const fill = document.getElementById('quiz-progress-fill');
  const skip = document.getElementById('quiz-skip');
  const total = quizState.questions.length;
  if(position) position.textContent = quizState.finished ? tOr('study_results', 'Results') : `${tOr('study_question', 'Question')} ${quizState.active ? quizState.currentIndex + 1 : 0} / ${total}`;
  if(fill) fill.style.width = `${total ? 100 * (quizState.currentIndex + (quizState.currentQuestion?.answered ? 1 : 0)) / total : 0}%`;
  if(skip) skip.disabled = !quizState.active || !!quizState.currentQuestion?.answered || quizState.currentQuestion?.type === 'matching';
  renderQuizStats(quizState);
  renderQuizStudioInsights();
  renderStudyOverview();
  renderQuizHistory();
  renderQuizSessionModeUi();
  if(quizState.active){
    renderQuizQuestion(quizState);
    const focusKey = `${quizState.startedAt}:${quizState.currentIndex}:${!!quizState.currentQuestion?.answered}:${quizState.currentQuestion?.pendingOptionId || ''}`;
    if(focusKey !== quizLastFocusKey){
      quizLastFocusKey = focusKey;
      requestAnimationFrame(()=>{
        const target = document.querySelector('#quiz-area #quiz-next-question, #quiz-area #quiz-typing-answer, #quiz-area [data-option-id].quiz-pending, #quiz-area [data-option-id], #quiz-area [data-match-pair-select]');
        target?.focus({ preventScroll: true });
      });
    }
    return;
  }
  if(quizState.finished){
    quizLastFocusKey = '';
    quizLastFinishedState = quizState;
    renderQuizSummary(quizState);
    return;
  }
  const area = document.getElementById('quiz-area');
  if(area) area.textContent = tOr('quiz_configure_and_start', 'Configure settings and press Start.');
}

function addWrongTermsToReviewList(){
  if(!quizLastFinishedState || !quizLastFinishedState.wrongAnswers) return;
  const wrong = quizLastFinishedState.wrongAnswers;
  if(wrong.length === 0) return;
  const review = getLocalReview();
  const exists = new Set(review.map(r => `${r.base_term_key || ''}|${r.base_dataset || ''}|${r.user_term_id || ''}`));

  for(const w of wrong){
    const key = `${w.baseTermKey || ''}|${w.sourceDataset || ''}|${w.userTermId || ''}`;
    if(exists.has(key)) continue;
    review.push({
      id: (crypto && crypto.randomUUID) ? crypto.randomUUID() : (Date.now().toString(16) + Math.random().toString(16).slice(2)),
      user_term_id: w.userTermId || null,
      base_term_key: w.baseTermKey || null,
      base_dataset: w.sourceDataset || null,
      difficulty: 3,
      last_seen: null,
      next_due: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    });
    exists.add(key);
  }
  setLocalReview(review);
  rebuildReviewListStateFromLocalReview();
  const area = document.getElementById('quiz-area');
  if(area){
    const note = document.createElement('div');
    note.className = 'muted';
    note.textContent = tOr('quiz_wrong_added_to_review', 'Wrong terms added to review list.');
    area.appendChild(note);
  }
}

function readQuizSettings(){
  const rawQuestionCount = Number(document.getElementById('quiz-question-count')?.value || 10);
  const rawOptionsCount = clampQuizOptionsCount(document.getElementById('quiz-options-count')?.value || 4);
  const front = String(document.getElementById('quiz-front-field')?.value || quizGeneratorFrontFieldKey || "");
  const back = String(document.getElementById('quiz-back-field')?.value || quizGeneratorBackFieldKey || "");
  const useDomainFields = !!(quizGeneratorDomainKey && front && back);
  const fromField = useDomainFields ? makeDomainFieldPairKey(quizGeneratorDomainKey, front) : (document.getElementById('quiz-from')?.value || "english_translation");
  const toField = useDomainFields ? makeDomainFieldPairKey(quizGeneratorDomainKey, back) : (document.getElementById('quiz-to')?.value || "latin_translation");
  return {
    quizType: document.getElementById('quiz-type')?.value || "multiple_choice",
    fromField,
    toField,
    questionCount: rawQuestionCount,
    optionsCount: rawOptionsCount,
    filters: {
      source: document.getElementById('quiz-source')?.value || 'all',
      useTimer: !!document.getElementById('quiz-use-timer')?.checked,
      onlyStarred: !!document.getElementById('quiz-only-starred')?.checked,
      preferWrong: !!document.getElementById('quiz-prefer-wrong')?.checked,
      doubleConfirm: !!document.getElementById('quiz-double-confirm')?.checked,
      selectionMode: document.getElementById('quiz-selection-mode')?.value || 'smart',
      sessionMode: quizSessionMode,
      domainKey: quizGeneratorDomainKey,
      subdivision1: normalizeSubdivisionSelection(quizGeneratorSubdivision1),
      subdivision2: normalizeSubdivisionSelection(quizGeneratorSubdivision2),
      subdivision3: normalizeSubdivisionSelection(quizGeneratorSubdivision3)
    }
  };
}

function getQuizStudioFilteredCandidates(settings = readQuizSettings()){
  let rows = buildQuizCandidates(settings.fromField, settings.toField).filter(c => c.fromTerm && c.toTerm);
  if(settings.filters.onlyStarred) rows = rows.filter(c => progressStore.isStarred(c.termId));
  const source = settings.filters.source;
  if(source === 'saved'){
    const savedIds = getSavedStudyIds();
    rows = rows.filter(c => savedIds.has(c.termId));
  }
  if(source === 'wrong' || source === 'difficult'){
    const progress = loadProgress(getUserStorageKey());
    rows = rows.filter(c => progress[c.termId] && (source === 'wrong' ? progress[c.termId].wrong > 0 : isDifficultStudyRecord(progress[c.termId])));
  }
  return rows;
}

function getQuizSessionCapacity(rows, type){
  const byPrompt = new Map();
  for(const row of rows){
    const prompt = normalizeAnswer(row.fromTerm);
    if(!byPrompt.has(prompt)) byPrompt.set(prompt, new Set());
    byPrompt.get(prompt).add(normalizeAnswer(row.toTerm));
  }
  if(type !== 'matching') return byPrompt.size;
  const answers = new Set();
  let count = 0;
  for(const row of rows){
    const prompt = normalizeAnswer(row.fromTerm);
    const answer = normalizeAnswer(row.toTerm);
    if(byPrompt.get(prompt)?.size !== 1 || answers.has(answer)) continue;
    answers.add(answer);
    count += 1;
  }
  return count;
}

function getQuizDistinctAnswerCount(rows){
  const seen = new Set();
  const answers = new Set();
  for(const row of rows){
    const prompt = normalizeAnswer(row.fromTerm);
    if(seen.has(prompt)) continue;
    seen.add(prompt);
    answers.add(normalizeAnswer(row.toTerm));
  }
  return answers.size;
}

function syncQuizSessionStageVisibility(forceVisible = null){
  const stage = document.getElementById("quiz-session-stage");
  const screen = document.getElementById("screen-quiz");
  if(!stage || !screen) return;
  const visible = typeof forceVisible === "boolean"
    ? forceVisible
    : screen.classList.contains("quiz-builder-collapsed");
  stage.classList.toggle("hidden", !visible);
}

function renderQuizStudioInsights(){
  const poolEl = document.getElementById("quiz-studio-pool");
  const planEl = document.getElementById("quiz-studio-plan");
  const retryBtn = document.getElementById("quiz-studio-retry-last-wrong");
  const reviewBtn = document.getElementById("quiz-studio-review-last-wrong");
  const countEl = document.getElementById("quiz-question-count");
  const countHintEl = document.getElementById("quiz-question-count-hint");
  const optionsEl = document.getElementById("quiz-options-count");
  const timerEl = document.getElementById("quiz-timer");
  const timerHintEl = document.getElementById("quiz-timer-hint");
  const settings = readQuizSettings();
  const filtered = getQuizStudioFilteredCandidates(settings);
  const capacity = getQuizSessionCapacity(filtered, settings.quizType);
  const answerCount = getQuizDistinctAnswerCount(filtered);
  const maxQuestions = Math.max(1, capacity);
  const normalizedQuestionCount = Math.max(settings.quizType === 'matching' && capacity >= 2 ? 2 : 1, clampQuizQuestionCount(settings.questionCount, maxQuestions));
  const normalizedOptionsCount = clampQuizOptionsCount(settings.optionsCount);
  const timerSeconds = filtered.length ? calculateQuizTimerSeconds({
    quizType: settings.quizType,
    questionCount: normalizedQuestionCount,
    optionsCount: normalizedOptionsCount,
    doubleConfirm: settings.filters.doubleConfirm
  }) : 0;
  if(countEl){
    countEl.min = settings.quizType === 'matching' ? '2' : '1';
    countEl.max = String(maxQuestions);
    countEl.value = String(normalizedQuestionCount);
  }
  if(countHintEl){
    countHintEl.textContent = capacity
      ? `${tOr('study_available_range', 'Available range')}: ${settings.quizType === 'matching' ? 2 : 1}-${maxQuestions}.`
      : tOr('study_no_pairs', 'No matching terms with both selected fields. Try another domain or direction.');
  }
  if(optionsEl){
    optionsEl.min = "2";
    optionsEl.max = "6";
    optionsEl.value = String(normalizedOptionsCount);
    optionsEl.disabled = !["multiple_choice", "mixed"].includes(settings.quizType);
  }
  if(timerEl){
    timerEl.value = settings.filters.useTimer && timerSeconds > 0 ? formatSecondsCompact(timerSeconds) : tOr('study_timer_off', 'Off');
    timerEl.dataset.seconds = String(timerSeconds);
  }
  if(timerHintEl){
    timerHintEl.textContent = !settings.filters.useTimer ? tOr('study_timer_pace', 'Study at your own pace. Enable the timer for a timed session.') : settings.quizType === "typing"
      ? tOr('study_timer_typing', 'Auto timer is extended for typing answers.')
      : settings.quizType === "matching"
        ? tOr('study_timer_matching', 'Auto timer scales with the number of pairs to match.')
        : tOr('study_timer_choices', 'Auto timer scales with question count and answer options.');
  }
  if(settings.filters.preferWrong){
    const wrongIds = new Set(getWrongTermIdsForPair(settings.fromField, settings.toField));
    const wrongCount = filtered.filter(c => wrongIds.has(c.termId)).length;
    if(planEl) planEl.dataset.wrongCount = String(wrongCount);
  }
  if(poolEl){
    poolEl.textContent = `${capacity} ${tOr('study_available_questions', 'available questions')}`;
  }
  if(planEl){
    if(capacity === 0){
      planEl.textContent = tOr('study_no_pairs', 'No matching terms with both selected fields. Try another domain or direction.');
    } else if(settings.quizType === 'matching' && capacity < 2){
      planEl.textContent = tOr('study_need_matching', 'Matching needs at least two distinct terms and answers. Try another direction.');
    } else if(['multiple_choice','mixed'].includes(settings.quizType) && answerCount < 2){
      planEl.textContent = tOr('study_need_options', 'Choose typed answers or a source with at least two distinct answers.');
    } else {
      const flags = [];
      if(settings.filters.onlyStarred) flags.push("starred");
      if(settings.filters.preferWrong) flags.push("weak-first");
      if(settings.filters.selectionMode === 'smart') flags.push("smart");
      if(settings.filters.sessionMode === 'exam') flags.push("exam");
      if(settings.filters.doubleConfirm) flags.push("double-confirm");
      if(settings.filters.useTimer) flags.push(`${formatSecondsCompact(timerSeconds)} timer`);
      const optionSegment = settings.quizType === "multiple_choice" ? ` | ${normalizedOptionsCount} options` : "";
      planEl.textContent = `${settings.quizType} | ${normalizedQuestionCount} questions${optionSegment}${flags.length ? ` | ${flags.join(", ")}` : ""}`;
    }
  }
  const hasWrong = !!(quizLastFinishedState && Array.isArray(quizLastFinishedState.wrongAnswers) && quizLastFinishedState.wrongAnswers.length);
  const startBtn = document.getElementById('start-quiz');
  if(startBtn) startBtn.disabled = !capacity || (settings.quizType === 'matching' && capacity < 2) || (['multiple_choice','mixed'].includes(settings.quizType) && answerCount < 2);
  if(retryBtn) retryBtn.disabled = !hasWrong;
  if(reviewBtn) reviewBtn.disabled = !hasWrong;
}

function applyQuizStudioPreset(presetKey){
  const typeEl = document.getElementById("quiz-type");
  const selectionEl = document.getElementById("quiz-selection-mode");
  const countEl = document.getElementById("quiz-question-count");
  const optionsEl = document.getElementById("quiz-options-count");
  const starredEl = document.getElementById("quiz-only-starred");
  const wrongEl = document.getElementById("quiz-prefer-wrong");
  const confirmEl = document.getElementById("quiz-double-confirm");
  const timerToggle = document.getElementById("quiz-use-timer");
  const preset = String(presetKey || "").trim().toLowerCase();

  if(starredEl) starredEl.checked = false;
  if(confirmEl) confirmEl.checked = false;
  if(selectionEl) selectionEl.value = "smart";
  setQuizSessionMode(preset === "exam" ? "exam" : "study");

  if(preset === "balanced"){
    if(typeEl) typeEl.value = "multiple_choice";
    if(countEl) countEl.value = "5";
    if(optionsEl) optionsEl.value = "4";
    if(wrongEl) wrongEl.checked = false;
    if(timerToggle) timerToggle.checked = false;
  } else if(preset === "exam"){
    if(typeEl) typeEl.value = "multiple_choice";
    if(countEl) countEl.value = "20";
    if(optionsEl) optionsEl.value = "4";
    if(selectionEl) selectionEl.value = "random";
    if(wrongEl) wrongEl.checked = false;
    if(timerToggle) timerToggle.checked = true;
  } else if(preset === "speed"){
    if(typeEl) typeEl.value = "mixed";
    if(countEl) countEl.value = "10";
    if(optionsEl) optionsEl.value = "4";
    if(wrongEl) wrongEl.checked = false;
    if(timerToggle) timerToggle.checked = false;
  } else if(preset === "recovery"){
    if(typeEl) typeEl.value = "mixed";
    if(countEl) countEl.value = "15";
    if(optionsEl) optionsEl.value = "4";
    if(wrongEl) wrongEl.checked = true;
    if(timerToggle) timerToggle.checked = false;
  }
  renderQuizStudioInsights();
}

function retryLastWrongTermsFromStudio(){
  retryFinishedMistakes();
}

function renderQuizGeneratorUi(){
  const domainsEl = document.getElementById("quiz-domains");
  const subWrap = document.getElementById("quiz-subdivision-wrap");
  const sub1Label = document.getElementById("quiz-subdivision1-label");
  const sub1Sel = document.getElementById("quiz-subdivision1");
  const sub2Wrap = document.getElementById("quiz-subdivision2-wrap");
  const sub2Label = document.getElementById("quiz-subdivision2-label");
  const sub2Sel = document.getElementById("quiz-subdivision2");
  const sub3Wrap = document.getElementById("quiz-subdivision3-wrap");
  const sub3Label = document.getElementById("quiz-subdivision3-label");
  const sub3Sel = document.getElementById("quiz-subdivision3");
  const frontSel = document.getElementById("quiz-front-field");
  const backSel = document.getElementById("quiz-back-field");
  const legacyFrom = document.getElementById("quiz-from");
  const legacyTo = document.getElementById("quiz-to");
  if(!domainsEl || !subWrap || !sub1Label || !sub1Sel || !sub2Wrap || !sub2Label || !sub2Sel || !sub3Wrap || !sub3Label || !sub3Sel || !frontSel || !backSel) return;
  if(!flashcardsV2State.loaded) return;

  const visibleAdapters = getVisibleStudyAdapters();
  if(!quizGeneratorDomainKey && visibleAdapters.length) quizGeneratorDomainKey = visibleAdapters[0].key;
  if(!visibleAdapters.some(adapter => adapter.key === quizGeneratorDomainKey)) quizGeneratorDomainKey = visibleAdapters[0]?.key || "";
  const domainSummary = document.getElementById('quiz-domain-summary');
  const currentAdapter = flashcardsV2State.adapterByKey.get(quizGeneratorDomainKey);
  if(domainSummary) domainSummary.textContent = currentAdapter ? localizeDatasetLabel(currentAdapter.key, currentAdapter.label) : tOr('study_choose_domain', 'Choose a domain');

  domainsEl.innerHTML = visibleAdapters.map(adapter => {
    const checked = adapter.key === quizGeneratorDomainKey ? " checked" : "";
    return `<label class="checkbox-item"><input type="radio" name="quiz-domain" data-quiz-domain="${escapeHTML(adapter.key)}"${checked} /> ${escapeHTML(localizeDatasetLabel(adapter.key, adapter.label))}</label>`;
  }).join("");

  const adapter = flashcardsV2State.adapterByKey.get(quizGeneratorDomainKey);
  const cfg = getFlashcardsSubdivisionConfig(adapter);
  subWrap.classList.toggle('is-progressive', !!cfg?.progressive);
  const domainRows = flashcardsV2State.allTerms.filter(row => row && row._domain === quizGeneratorDomainKey);
  const hideLevel = (wrap, container)=>{ wrap.classList.add('hidden'); if(container) container.innerHTML=''; };
  if(!cfg){
    subWrap.classList.add("hidden");
    hideLevel(sub2Wrap, sub2Sel); hideLevel(sub3Wrap, sub3Sel);
    quizGeneratorSubdivision1 = []; quizGeneratorSubdivision2 = []; quizGeneratorSubdivision3 = [];
    sub1Sel.innerHTML = "";
  } else {
    subWrap.classList.remove("hidden");
    sub1Label.textContent = cfg.level1?.label || tOr("quiz_subdivision", "Subdivision");
    const opts1 = cfg.level1 ? getSubdivisionOptions(adapter, cfg.level1.key, domainRows) : [];
    const selected1 = normalizeSubdivisionSelection(quizGeneratorSubdivision1).filter(value => opts1.includes(value));
    quizGeneratorSubdivision1 = selected1;
    const render1 = cfg.progressive ? renderProgressiveStudyChoices : renderSubdivisionChecklist;
    render1(sub1Sel, opts1, selected1, nextValues => {
      quizGeneratorSubdivision1 = nextValues;
      renderQuizGeneratorUi(); renderQuizStudioInsights();
    });

    if(cfg.level2 && (!cfg.progressive || subdivisionHasSelection(quizGeneratorSubdivision1))){
      sub2Wrap.classList.remove("hidden");
      sub2Label.textContent = cfg.level2.label;
      const rows2 = subdivisionHasSelection(quizGeneratorSubdivision1)
        ? domainRows.filter(row => normalizeSubdivisionSelection(quizGeneratorSubdivision1).includes(getSubdivisionRowValue(row, adapter, cfg.level1.key)))
        : domainRows;
      const opts2 = getSubdivisionOptions(adapter, cfg.level2.key, rows2);
      const selected2 = normalizeSubdivisionSelection(quizGeneratorSubdivision2).filter(value => opts2.includes(value));
      quizGeneratorSubdivision2 = selected2;
      if(cfg.progressive){
        const groups2 = getProgressiveSubdivisionGroups(rows2, adapter, cfg.level1.key, cfg.level2.key, quizGeneratorSubdivision1);
        renderProgressiveStudyGroups(sub2Sel, groups2, selected2, nextValues => {
          quizGeneratorSubdivision2 = nextValues;
          renderQuizGeneratorUi(); renderQuizStudioInsights();
        });
      } else {
        renderSubdivisionChecklist(sub2Sel, opts2, selected2, nextValues => {
          quizGeneratorSubdivision2 = nextValues;
          renderQuizGeneratorUi(); renderQuizStudioInsights();
        });
      }
    } else { quizGeneratorSubdivision2 = []; hideLevel(sub2Wrap, sub2Sel); }

    if(cfg.level3 && subdivisionHasSelection(quizGeneratorSubdivision2)){
      sub3Wrap.classList.remove("hidden");
      sub3Label.textContent = cfg.level3.label;
      const rows3 = domainRows.filter(row =>
        (!subdivisionHasSelection(quizGeneratorSubdivision1) || normalizeSubdivisionSelection(quizGeneratorSubdivision1).includes(getSubdivisionRowValue(row, adapter, cfg.level1.key))) &&
        (!subdivisionHasSelection(quizGeneratorSubdivision2) || normalizeSubdivisionSelection(quizGeneratorSubdivision2).includes(getSubdivisionRowValue(row, adapter, cfg.level2.key)))
      );
      const opts3 = getSubdivisionOptions(adapter, cfg.level3.key, rows3);
      const selected3 = normalizeSubdivisionSelection(quizGeneratorSubdivision3).filter(value => opts3.includes(value));
      quizGeneratorSubdivision3 = selected3;
      renderProgressiveStudyChoices(sub3Sel, opts3, selected3, nextValues => {
        quizGeneratorSubdivision3 = nextValues;
        renderQuizStudioInsights();
      });
    } else { quizGeneratorSubdivision3 = []; hideLevel(sub3Wrap, sub3Sel); }
  }

  const options = getFieldOptionsForDomains([quizGeneratorDomainKey]);
  frontSel.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  backSel.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  const keys = options.map(opt => opt.key);
  const preferred = getPreferredStudyFields(keys, quizGeneratorDomainKey);
  if(!keys.includes(quizGeneratorFrontFieldKey)) quizGeneratorFrontFieldKey = preferred.front;
  if(!keys.includes(quizGeneratorBackFieldKey) || quizGeneratorBackFieldKey === quizGeneratorFrontFieldKey){
    quizGeneratorBackFieldKey = preferred.back !== quizGeneratorFrontFieldKey ? preferred.back : keys.find(k => k !== quizGeneratorFrontFieldKey) || "";
  }
  if(quizGeneratorFrontFieldKey) frontSel.value = quizGeneratorFrontFieldKey;
  if(quizGeneratorBackFieldKey) backSel.value = quizGeneratorBackFieldKey;
  if(legacyFrom) legacyFrom.value = makeDomainFieldPairKey(quizGeneratorDomainKey, quizGeneratorFrontFieldKey);
  if(legacyTo) legacyTo.value = makeDomainFieldPairKey(quizGeneratorDomainKey, quizGeneratorBackFieldKey);
}

function initQuizGeneratorUI(){
  const domainsEl = document.getElementById("quiz-domains");
  const sub1Sel = document.getElementById("quiz-subdivision1");
  const sub2Sel = document.getElementById("quiz-subdivision2");
  const frontSel = document.getElementById("quiz-front-field");
  const backSel = document.getElementById("quiz-back-field");
  const watchedIds = ["quiz-type", "quiz-selection-mode", "quiz-question-count", "quiz-options-count", "quiz-use-timer", "quiz-only-starred", "quiz-prefer-wrong", "quiz-double-confirm", "quiz-source"];
  if(!domainsEl || !sub1Sel || !sub2Sel || !frontSel || !backSel) return;
  if(domainsEl.dataset.bound === "1") return;
  domainsEl.dataset.bound = "1";

  ensureFlashcardsV2DataLoaded().then(()=>{
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
  });

  domainsEl.addEventListener("change", (event)=>{
    const hit = event.target instanceof HTMLInputElement
      ? String(event.target.getAttribute("data-quiz-domain") || "")
      : "";
    if(!hit) return;
    quizGeneratorDomainKey = hit;
    quizGeneratorSubdivision1 = [];
    quizGeneratorSubdivision2 = [];
    quizGeneratorSubdivision3 = [];
    quizGeneratorFrontFieldKey = "";
    quizGeneratorBackFieldKey = "";
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
  });

  frontSel.addEventListener("change", ()=>{
    quizGeneratorFrontFieldKey = String(frontSel.value || "");
    if(quizGeneratorFrontFieldKey === String(backSel.value || "")){
      const alt = [...backSel.options].map(opt => opt.value).find(v => v !== quizGeneratorFrontFieldKey);
      if(alt){
        backSel.value = alt;
        quizGeneratorBackFieldKey = alt;
      }
    }
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
  });

  backSel.addEventListener("change", ()=>{
    quizGeneratorBackFieldKey = String(backSel.value || "");
    if(quizGeneratorBackFieldKey === String(frontSel.value || "")){
      const alt = [...frontSel.options].map(opt => opt.value).find(v => v !== quizGeneratorBackFieldKey);
      if(alt){
        frontSel.value = alt;
        quizGeneratorFrontFieldKey = alt;
      }
    }
    renderQuizGeneratorUi();
    renderQuizStudioInsights();
  });

  watchedIds.forEach(id => {
    const el = document.getElementById(id);
    if(!el) return;
    el.addEventListener("change", renderQuizStudioInsights);
  });
  document.querySelectorAll('[data-study-count]').forEach(button => button.addEventListener('click', ()=>{
    const input = document.getElementById('quiz-question-count');
    if(input) input.value = button.getAttribute('data-study-count') || '10';
    renderQuizStudioInsights();
  }));
}

function setQuizSetupCollapsed(collapsed){
  const builderCard = document.getElementById("quiz-builder-card");
  const toggleBtn = document.getElementById("quiz-builder-toggle");
  const screen = document.getElementById("screen-quiz");
  const legacyToggle = document.getElementById("quiz-settings-toggle");
  if(builderCard) builderCard.classList.toggle("hidden", !!collapsed);
  if(screen) screen.classList.toggle("quiz-builder-collapsed", !!collapsed);
  if(toggleBtn){
    toggleBtn.classList.toggle("hidden", !collapsed);
    toggleBtn.textContent = `← ${tOr('study_quiz_setup', 'Quiz setup')}`;
  }
  if(legacyToggle){
    legacyToggle.classList.add("hidden");
    legacyToggle.textContent = collapsed
      ? tOr("quiz_settings_show", "Show quiz settings")
      : tOr("quiz_settings_hide", "Hide quiz settings");
  }
  const resume = document.getElementById('quiz-resume');
  if(resume) resume.classList.toggle('hidden', !!collapsed || !quizEngine.getQuizState().active);
  syncQuizSessionStageVisibility(!!collapsed);
}

function startQuiz({ retryItems = null, configOverrides = null } = {}){
  const area = document.getElementById('quiz-area');
  const builderMsg = document.getElementById('quiz-builder-msg');
  if(builderMsg) builderMsg.textContent = '';
  if(area) area.innerHTML = '';
  const defaults = readQuizSettings();
  const cfg = { ...defaults, ...(configOverrides || {}) };
  cfg.filters = { ...(defaults.filters || {}), ...((configOverrides && configOverrides.filters) || {}) };
  const sessionCandidates = resolveQuizCandidatesForSession({
    fromField: cfg.fromField,
    toField: cfg.toField,
    filters: cfg.filters,
    retryItems,
    termIds: cfg.termIds || null,
    customFilters: cfg.customFilters || null
  });
  cfg.questionCount = Math.max(cfg.quizType === 'matching' ? 2 : 1, clampQuizQuestionCount(cfg.questionCount, getQuizSessionCapacity(sessionCandidates, cfg.quizType) || 1));
  cfg.optionsCount = clampQuizOptionsCount(cfg.optionsCount);
  cfg.filters.timerSeconds = cfg.filters.useTimer ? calculateQuizTimerSeconds({
    quizType: cfg.quizType,
    questionCount: cfg.questionCount,
    optionsCount: cfg.optionsCount,
    doubleConfirm: cfg.filters.doubleConfirm
  }) : 0;
  quizStudySnapshot = loadProgress(getUserStorageKey());
  const startRes = quizEngine.startQuiz({
    candidates: sessionCandidates,
    quizType: cfg.quizType || "multiple_choice",
    fromField: cfg.fromField,
    toField: cfg.toField,
    questionCount: cfg.questionCount,
    optionsCount: cfg.optionsCount,
    filters: { ...cfg.filters, customFilters: cfg.customFilters || null }
  });
  if(!startRes.ok){
    const message = !sessionCandidates.length
      ? cfg.filters.source === 'saved' ? tOr('study_no_saved_quiz', 'No saved terms have both selected fields. Save a term or change the direction.')
        : cfg.filters.source === 'wrong' ? tOr('study_no_mistakes_quiz', 'No quiz mistakes in this domain and direction yet.')
        : tOr('study_no_pairs', 'No matching terms have both selected fields. Choose another domain or direction.')
      : startRes.reason === 'quiz_err_need_two_pairs' ? tOr('study_need_options', 'Multiple choice needs at least two distinct answers. Choose typed answers or another source.')
      : t(startRes.reason) || startRes.reason;
    if(area) area.textContent = message;
    if(builderMsg) builderMsg.textContent = message;
    renderQuizStats(quizEngine.getQuizState());
    syncQuizSessionStageVisibility(false);
    return;
  }
  setQuizSetupCollapsed(true);
  renderQuizUI();
}

function handleQuizKeyboardShortcuts(event){
  const quizState = quizEngine.getQuizState();
  if(!quizState.active) return;
  const screen = document.getElementById('screen-quiz');
  if(!screen || screen.classList.contains('hidden')) return;
  const q = quizState.currentQuestion;
  if(!q) return;
  if(event.key === 'Escape'){
    event.preventDefault();
    quizEngine.finishQuiz();
    renderQuizUI();
    return;
  }
  if(q.type === "matching") return;

  if(q.type === "typing"){
    if(event.key === 'Enter'){
      if(!q.answered){
        const input = document.getElementById('quiz-typing-answer');
        if(input){
          event.preventDefault();
          const res = quizEngine.answerQuestion(q.id, input.value || "");
          if(res.ok) renderQuizUI();
        }
      } else {
        event.preventDefault();
        quizEngine.nextQuestion();
        renderQuizUI();
      }
    }
    return;
  }

  if(/^[1-6]$/.test(event.key) && !q.answered){
    const idx = Number(event.key) - 1;
    const option = q.options[idx];
    if(option){
      event.preventDefault();
      handleMultipleChoiceSelection(q, option.id);
    }
    return;
  }

  if(event.key === 'Enter' && !q.answered){
    const pendingOptionId = String(q.pendingOptionId || "");
    if(pendingOptionId && quizRequiresDoubleConfirm(quizState)){
      event.preventDefault();
      handleMultipleChoiceSelection(q, pendingOptionId);
    }
    return;
  }

  if(event.key === 'Enter' && q.answered){
    event.preventDefault();
    quizEngine.nextQuestion();
    renderQuizUI();
  }
}

const FLASHCARD_SCHEDULE_KEY = "flashcards/schedule_v1";
const FLASHCARD_STATS_KEY = "flashcards/stats_v1";
const FLASHCARD_CUSTOM_DECKS_KEY = "flashcards/custom_decks_v1";

const flashcardState = {
  categoryKey: "all",
  subcategoryKey: "all",
  deckId: "all",
  frontField: "english_translation",
  backField: "latin_translation",
  shuffle: false,
  terms: [],
  currentCard: null,
  flipped: false
};

function readFlashcardSchedule(){
  if(isProfileSessionActive()){
    const records = userProfile.flashcards.schedule && typeof userProfile.flashcards.schedule === "object"
      ? userProfile.flashcards.schedule
      : {};
    return { records: deepClone(records) };
  }
  return readJsonLS(FLASHCARD_SCHEDULE_KEY, { records: {} }) || { records: {} };
}

function writeFlashcardSchedule(data){
  if(isProfileSessionActive()){
    const records = data && data.records && typeof data.records === "object" ? data.records : {};
    userProfile.flashcards.schedule = deepClone(records);
    markProfileDirty();
    return;
  }
  writeJsonLS(FLASHCARD_SCHEDULE_KEY, data || { records: {} });
}

function readFlashcardStats(){
  if(isProfileSessionActive()){
    const stats = userProfile.flashcards.stats && typeof userProfile.flashcards.stats === "object"
      ? userProfile.flashcards.stats
      : {};
    return deepClone(stats);
  }
  return readJsonLS(FLASHCARD_STATS_KEY, {}) || {};
}

function writeFlashcardStats(data){
  if(isProfileSessionActive()){
    userProfile.flashcards.stats = data && typeof data === "object" ? deepClone(data) : {};
    markProfileDirty();
    return;
  }
  writeJsonLS(FLASHCARD_STATS_KEY, data || {});
}

function getTodayIsoDate(){
  return new Date().toISOString().slice(0, 10);
}

function getTodayFlashcardStats(){
  const all = readFlashcardStats();
  return all[getTodayIsoDate()] || { reviewed: 0, correct: 0, streak: 0, longestStreak: 0 };
}

function updateTodayFlashcardStats(isCorrect){
  const all = readFlashcardStats();
  const key = getTodayIsoDate();
  const row = all[key] || { reviewed: 0, correct: 0, streak: 0, longestStreak: 0 };
  row.reviewed += 1;
  if(isCorrect){
    row.correct += 1;
    row.streak += 1;
    row.longestStreak = Math.max(row.longestStreak, row.streak);
  } else {
    row.streak = 0;
  }
  all[key] = row;
  writeFlashcardStats(all);
}

function getUserTermId(row){
  const idPart = String((row && row.id) || "").trim();
  if(idPart) return `user:${idPart}`;
  const fallback = `${String((row && row.english) || "").trim()}|${String((row && row.latin) || "").trim()}`;
  return `user:${fallback}`;
}

function computeFlashcardCounters(terms, frontField, backField, deckId){
  const now = Date.now();
  let dueNow = 0;
  let newCards = 0;
  let learned = 0;
  for(const term of terms){
    const rec = getFlashcardRecord(term.termId, frontField, backField, deckId);
    if(!rec){
      newCards += 1;
      continue;
    }
    if((Number(rec.reps) || 0) > 0) learned += 1;
    const dueAtMs = rec.dueAt ? new Date(rec.dueAt).getTime() : 0;
    if(dueAtMs <= now) dueNow += 1;
  }
  return { dueNow, newCards, learned };
}

function getNextDueCard(terms, frontField, backField, deckId, shuffleMode){
  const now = Date.now();
  const due = [];
  const fresh = [];
  for(const term of terms){
    const rec = getFlashcardRecord(term.termId, frontField, backField, deckId);
    if(!rec){
      fresh.push({ term, rec: null });
      continue;
    }
    const dueAtMs = rec.dueAt ? new Date(rec.dueAt).getTime() : 0;
    if(dueAtMs <= now){
      due.push({ term, rec, dueAtMs });
    }
  }
  if(due.length > 0){
    if(shuffleMode){
      return due[Math.floor(Math.random() * due.length)].term;
    }
    due.sort((a, b)=>a.dueAtMs - b.dueAtMs);
    return due[0].term;
  }
  if(fresh.length > 0){
    if(shuffleMode){
      return fresh[Math.floor(Math.random() * fresh.length)].term;
    }
    return fresh[0].term;
  }
  return null;
}

const flashcardEngine = {
  startSession({ categoryKey, subcategoryKey, deckId, frontField, backField, shuffle }){
    let terms = buildFlashcardTerms();
    terms = filterTermsByCategoryAndSubdivision(terms, categoryKey, subcategoryKey);
    terms = filterTermsByDeck(terms, deckId);
    terms = filterTermsByLanguages(terms, frontField, backField);
    flashcardState.categoryKey = categoryKey;
    flashcardState.subcategoryKey = subcategoryKey;
    flashcardState.deckId = deckId;
    flashcardState.frontField = frontField;
    flashcardState.backField = backField;
    flashcardState.shuffle = !!shuffle;
    flashcardState.terms = terms;
    flashcardState.currentCard = getNextDueCard(terms, frontField, backField, deckId, !!shuffle);
    flashcardState.flipped = false;
    return this.getState();
  },
  flipCurrent(){
    if(!flashcardState.currentCard) return this.getState();
    flashcardState.flipped = !flashcardState.flipped;
    return this.getState();
  },
  gradeCurrent(grade){
    const card = flashcardState.currentCard;
    if(!card) return this.getState();
    const frontField = flashcardState.frontField;
    const backField = flashcardState.backField;
    const deckId = flashcardState.deckId;
    const now = new Date();
    const current = getFlashcardRecord(card.termId, frontField, backField, deckId) || {
      intervalDays: 0,
      ease: 2.5,
      reps: 0,
      lapses: 0,
      seenCount: 0
    };
    let ease = Number(current.ease || 2.5);
    let reps = Number(current.reps || 0);
    let intervalDays = Number(current.intervalDays || 0);
    let dueAt = new Date(now.getTime());

    if(grade === "again"){
      reps = 0;
      intervalDays = 0;
      ease = Math.max(1.3, ease - 0.2);
      current.lapses = Number(current.lapses || 0) + 1;
      dueAt = new Date(now.getTime() + 60 * 1000);
      updateTodayFlashcardStats(false);
    } else if(grade === "hard"){
      reps += 1;
      intervalDays = reps <= 1 ? 1 : Math.max(1, Math.round(Math.max(1, intervalDays) * 1.2));
      ease = Math.max(1.3, ease - 0.15);
      dueAt = new Date(now.getTime() + intervalDays * 86400000);
      updateTodayFlashcardStats(true);
    } else if(grade === "good"){
      reps += 1;
      if(reps === 1) intervalDays = 1;
      else if(reps === 2) intervalDays = 3;
      else intervalDays = Math.max(1, Math.round(Math.max(1, intervalDays) * ease));
      dueAt = new Date(now.getTime() + intervalDays * 86400000);
      updateTodayFlashcardStats(true);
    } else {
      reps += 1;
      if(reps === 1) intervalDays = 3;
      else intervalDays = Math.max(1, Math.round(Math.max(1, intervalDays) * ease * 1.3));
      ease = Math.min(3.0, ease + 0.1);
      dueAt = new Date(now.getTime() + intervalDays * 86400000);
      updateTodayFlashcardStats(true);
    }

    setFlashcardRecord(card.termId, frontField, backField, deckId, {
      ...current,
      intervalDays,
      ease,
      reps,
      seenCount: Number(current.seenCount || 0) + 1,
      lastGrade: grade,
      lastReviewedAt: now.toISOString(),
      dueAt: dueAt.toISOString()
    });

    flashcardState.currentCard = getNextDueCard(
      flashcardState.terms,
      flashcardState.frontField,
      flashcardState.backField,
      flashcardState.deckId,
      flashcardState.shuffle
    );
    flashcardState.flipped = false;
    return this.getState();
  },
  resetCurrentDeckProgress(){
    removeFlashcardDeckProgress(
      flashcardState.frontField,
      flashcardState.backField,
      flashcardState.deckId
    );
    flashcardState.currentCard = getNextDueCard(
      flashcardState.terms,
      flashcardState.frontField,
      flashcardState.backField,
      flashcardState.deckId,
      flashcardState.shuffle
    );
    flashcardState.flipped = false;
    return this.getState();
  },
  getState(){
    const counters = computeFlashcardCounters(
      flashcardState.terms,
      flashcardState.frontField,
      flashcardState.backField,
      flashcardState.deckId
    );
    const today = getTodayFlashcardStats();
    return {
      ...flashcardState,
      counters,
      today
    };
  }
};

function setFlashcardCustomMessage(text){
  const msg = document.getElementById("flashcard-custom-msg");
  if(msg) msg.textContent = text || "";
}

function parseCustomCardTags(raw){
  return String(raw || "").split(",").map(x => x.trim()).filter(Boolean);
}

function renderFlashcardCustomDeckSelectors(){
  const manageSel = document.getElementById("flashcard-manage-deck-select");
  const cardDeckSel = document.getElementById("flashcard-custom-card-deck");
  const rows = getCustomDeckRows();
  const html = rows.length
    ? rows.map(d => `<option value="${escapeHTML(d.id)}">${escapeHTML(d.name || "Custom deck")}</option>`).join("")
    : '<option value="">No custom decks</option>';
  if(manageSel){
    const cur = manageSel.value;
    manageSel.innerHTML = html;
    if(rows.some(d => d.id === cur)) manageSel.value = cur;
  }
  if(cardDeckSel){
    const cur = cardDeckSel.value;
    cardDeckSel.innerHTML = html;
    if(rows.some(d => d.id === cur)) cardDeckSel.value = cur;
  }
}

function renderCustomCardSelect(){
  const cardSel = document.getElementById("flashcard-custom-card-select");
  const deckSel = document.getElementById("flashcard-custom-card-deck");
  if(!cardSel || !deckSel) return;
  const deckId = String(deckSel.value || "");
  const cards = deckId ? appStorage.getCardsByDeckSync(deckId) : [];
  if(cards.length < 1){
    cardSel.innerHTML = '<option value="">No cards in selected deck</option>';
    return;
  }
  cardSel.innerHTML = ['<option value="">Select card</option>']
    .concat(cards.map(c => `<option value="${escapeHTML(c.id)}">${escapeHTML(c.frontText || "(untitled)")}</option>`))
    .join("");
}

function clearCustomCardEditor(){
  flashcardState.editingCustomCardId = null;
  ["flashcard-custom-front","flashcard-custom-back","flashcard-custom-notes","flashcard-custom-tags"].forEach(id => {
    const el = document.getElementById(id);
    if(el) el.value = "";
  });
  const sel = document.getElementById("flashcard-custom-card-select");
  if(sel) sel.value = "";
}

function loadCustomCardEditor(cardId){
  const id = String(cardId || "");
  if(!id){
    clearCustomCardEditor();
    return;
  }
  const hit = appStorage.getCardsSync().find(c => c && c.id === id);
  if(!hit) return;
  flashcardState.editingCustomCardId = hit.id;
  const put = (elId, value)=>{ const el = document.getElementById(elId); if(el) el.value = value; };
  put("flashcard-custom-front", hit.frontText || "");
  put("flashcard-custom-back", hit.backText || "");
  put("flashcard-custom-notes", hit.notes || "");
  put("flashcard-custom-tags", Array.isArray(hit.tags) ? hit.tags.join(", ") : "");
  const deckSel = document.getElementById("flashcard-custom-card-deck");
  if(deckSel) deckSel.value = hit.deckId || "";
}

function saveCustomCardFromEditor(){
  const deckId = String(document.getElementById("flashcard-custom-card-deck")?.value || "");
  const frontText = String(document.getElementById("flashcard-custom-front")?.value || "").trim();
  const backText = String(document.getElementById("flashcard-custom-back")?.value || "").trim();
  const notes = String(document.getElementById("flashcard-custom-notes")?.value || "").trim();
  const tags = parseCustomCardTags(document.getElementById("flashcard-custom-tags")?.value || "");
  if(!deckId){
    setFlashcardCustomMessage("Select a deck first.");
    return;
  }
  if(!frontText || !backText){
    setFlashcardCustomMessage("Front and back text are required.");
    return;
  }
  const existing = flashcardState.editingCustomCardId
    ? appStorage.getCardsSync().find(c => c && c.id === flashcardState.editingCustomCardId)
    : null;
  const saved = appStorage.upsertCard({
    id: existing ? existing.id : null,
    createdAt: existing ? existing.createdAt : null,
    deckId,
    frontText,
    backText,
    notes,
    tags
  });
  flashcardState.editingCustomCardId = saved.id;
  setFlashcardCustomMessage("Card saved.");
  refreshFlashcardsSession();
}

function deleteCustomCardFromEditor(){
  const selected = String(document.getElementById("flashcard-custom-card-select")?.value || flashcardState.editingCustomCardId || "");
  if(!selected){
    setFlashcardCustomMessage("Select a card first.");
    return;
  }
  if(!confirm("Delete selected card?")) return;
  appStorage.deleteCard(selected);
  clearCustomCardEditor();
  setFlashcardCustomMessage("Card deleted.");
  refreshFlashcardsSession();
}

function importCustomCardsCsv(text, deckId){
  const rows = parseCSVLines(text || "");
  if(rows.length < 2) return 0;
  const parsed = rowsToObjectsWithHeaders(rows);
  let inserted = 0;
  for(const row of (parsed.objects || [])){
    const frontText = String(row.front || row.frontText || "").trim();
    const backText = String(row.back || row.backText || "").trim();
    if(!frontText || !backText) continue;
    const notes = String(row.notes || "").trim();
    const tags = String(row.tags || "").split(/[;,]/).map(x => x.trim()).filter(Boolean);
    appStorage.upsertCard({ deckId, frontText, backText, notes, tags });
    inserted += 1;
  }
  return inserted;
}

function renderFlashcardDeckSelect(){
  const select = document.getElementById("flashcard-deck-select");
  if(!select) return;
  const custom = getCustomDeckRows();
  const options = [
    { id: "all", label: "All terms" },
    { id: "starred", label: "Starred terms" },
    { id: "wrong", label: "Wrong terms (review list)" },
    ...custom.map(d => ({ id: `custom:${d.id}`, label: `Custom deck: ${d.name}` }))
  ];
  const ids = new Set(options.map(o => o.id));
  if(!ids.has(flashcardState.deckId)) flashcardState.deckId = "all";
  select.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.id)}"${opt.id === flashcardState.deckId ? " selected" : ""}>${escapeHTML(opt.label)}</option>`).join("");
}

const FLASHCARD_FIELD_EXCLUDE = new Set([
  "id",
  "createdAt",
  "updatedAt",
  "created_at",
  "updated_at",
  "termId",
  "customCardId",
  "customDeckId",
  "sourceType",
  "sourceDataset",
  "baseTermKey",
  "userTermId",
  "frontText",
  "backText"
]);

const FLASHCARD_FIELD_PREFERRED_ORDER = [
  "english_translation",
  "german_translation",
  "slovak_translation",
  "latin_translation",
  "english_definition",
  "german_definition",
  "slovak_definition",
  "notes",
  "abbreviation",
  "category"
];

const FLASHCARD_FIELD_LABELS = {
  english_translation: "English",
  german_translation: "German",
  slovak_translation: "Slovak",
  latin_translation: "Latin",
  english_definition: "English definition",
  german_definition: "German definition",
  slovak_definition: "Slovak definition"
};

function getFlashcardCategoryLabel(categoryKey){
  const key = String(categoryKey || "all");
  if(key === "all") return "All categories";
  if(key === "source:manual_entry") return "Manual entries";
  if(key === "source:custom_cards") return "Custom cards";
  if(key.startsWith("group:")){
    const groupKey = key.slice("group:".length);
    return SEARCH_GROUP_LABEL_BY_KEY[groupKey] || formatHeaderLabel(groupKey);
  }
  return "Category";
}

function getFlashcardSourceEntries(terms){
  const byPath = new Map();
  for(const term of (terms || [])){
    if(!term || term.sourceType !== "base") continue;
    const sourcePath = String(term.__sourcePath || "").trim();
    if(!sourcePath || byPath.has(sourcePath)) continue;
    byPath.set(sourcePath, {
      id: `source:${sourcePath}`,
      sourcePath,
      groupKey: String(term.__group || ""),
      datasetKey: String(term.__dataset || ""),
      datasetLabel: String(term.__datasetLabel || term.__dataset || "Dataset"),
      sourceLabel: String(term.__sourceLabel || term.__datasetLabel || term.__dataset || "Source")
    });
  }
  return [...byPath.values()];
}

function filterTermsByCategoryAndSubdivision(terms, categoryKey, subcategoryKey){
  const category = String(categoryKey || "all");
  const subdivision = String(subcategoryKey || "all");
  let rows = (terms || []).slice();

  if(category.startsWith("group:")){
    const groupKey = category.slice("group:".length);
    rows = rows.filter(term => term && term.sourceType === "base" && String(term.__group || "") === groupKey);
  } else if(category === "source:manual_entry"){
    rows = rows.filter(term => term && term.sourceType === "user");
  } else if(category === "source:custom_cards"){
    rows = rows.filter(term => term && term.sourceType === "custom");
  }

  if(subdivision !== "all" && subdivision.startsWith("source:")){
    const sourcePath = subdivision.slice("source:".length);
    rows = rows.filter(term => term && String(term.__sourcePath || "") === sourcePath);
  }
  return rows;
}

function getFlashcardFieldOptions(terms){
  const found = new Set();
  for(const term of (terms || [])){
    if(!term || term.sourceType === "custom") continue;
    for(const field of Object.keys(term)){
      if(!field || field.startsWith("__") || FLASHCARD_FIELD_EXCLUDE.has(field)) continue;
      const value = String(term[field] || "").trim();
      if(value) found.add(field);
    }
  }
  if(found.size === 0){
    found.add("english_translation");
    found.add("latin_translation");
  }
  const sorted = [...found].sort((a, b)=>{
    const ia = FLASHCARD_FIELD_PREFERRED_ORDER.indexOf(a);
    const ib = FLASHCARD_FIELD_PREFERRED_ORDER.indexOf(b);
    if(ia >= 0 || ib >= 0){
      if(ia < 0) return 1;
      if(ib < 0) return -1;
      return ia - ib;
    }
    return a.localeCompare(b);
  });
  return sorted.map(field => ({
    field,
    label: FLASHCARD_FIELD_LABELS[field] || formatHeaderLabel(field)
  }));
}

function normalizeFlashcardFieldSelection(scopeTerms){
  const options = getFlashcardFieldOptions(scopeTerms);
  const ids = new Set(options.map(x => x.field));
  if(!ids.has(flashcardState.frontField)){
    flashcardState.frontField = options[0] ? options[0].field : "english_translation";
  }
  if(!ids.has(flashcardState.backField)){
    const fallback = options.find(x => x.field !== flashcardState.frontField);
    flashcardState.backField = fallback ? fallback.field : flashcardState.frontField;
  }
  return options;
}

function renderFlashcardCategorySelect(terms){
  const select = document.getElementById("flashcard-category-select");
  if(!select) return;
  const options = [
    { id: "all", label: "All categories" },
    ...SEARCH_GROUP_DEFINITIONS.map(group => ({ id: `group:${group.key}`, label: group.label })),
    { id: "source:manual_entry", label: "Manual entries" },
    { id: "source:custom_cards", label: "Custom cards" }
  ];
  const ids = new Set(options.map(opt => opt.id));
  if(!ids.has(flashcardState.categoryKey)) flashcardState.categoryKey = "all";
  select.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.id)}"${opt.id === flashcardState.categoryKey ? " selected" : ""}>${escapeHTML(opt.label)}</option>`).join("");
}

function renderFlashcardSubdivisionSelect(terms){
  const select = document.getElementById("flashcard-subcategory-select");
  if(!select) return;
  const sourceEntries = getFlashcardSourceEntries(terms);
  let entries = sourceEntries;
  if(String(flashcardState.categoryKey || "").startsWith("group:")){
    const groupKey = String(flashcardState.categoryKey).slice("group:".length);
    entries = entries.filter(entry => entry.groupKey === groupKey);
  } else if(flashcardState.categoryKey === "source:manual_entry" || flashcardState.categoryKey === "source:custom_cards"){
    entries = [];
  }
  const options = [
    { id: "all", label: "All subdivisions" },
    ...entries.map(entry => ({
      id: entry.id,
      label: entry.datasetLabel === entry.sourceLabel
        ? entry.sourceLabel
        : `${entry.datasetLabel}: ${entry.sourceLabel}`
    }))
  ];
  const ids = new Set(options.map(opt => opt.id));
  if(!ids.has(flashcardState.subcategoryKey)) flashcardState.subcategoryKey = "all";
  select.disabled = options.length <= 1;
  select.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.id)}"${opt.id === flashcardState.subcategoryKey ? " selected" : ""}>${escapeHTML(opt.label)}</option>`).join("");
}

function renderFlashcardsUI(){
  const categorySel = document.getElementById("flashcard-category-select");
  const subcategorySel = document.getElementById("flashcard-subcategory-select");
  const deckSel = document.getElementById("flashcard-deck-select");
  const frontSel = document.getElementById("flashcard-front-lang");
  const backSel = document.getElementById("flashcard-back-lang");
  const countersEl = document.getElementById("flashcard-counters");
  const statsEl = document.getElementById("flashcard-stats");
  const cardBtn = document.getElementById("flashcard-card");
  const frontText = document.getElementById("flashcard-front-text");
  const backText = document.getElementById("flashcard-back-text");
  const backDef = document.getElementById("flashcard-back-def");
  const grades = document.getElementById("flashcard-grades");
  if(!categorySel || !subcategorySel || !deckSel || !frontSel || !backSel || !countersEl || !statsEl || !cardBtn || !frontText || !backText || !backDef || !grades) return;

  const allTerms = buildFlashcardTerms();
  const termScope = filterTermsByDeck(
    filterTermsByCategoryAndSubdivision(allTerms, flashcardState.categoryKey, flashcardState.subcategoryKey),
    flashcardState.deckId
  );
  const fieldOptions = normalizeFlashcardFieldSelection(termScope);

  renderFlashcardCategorySelect(allTerms);
  renderFlashcardSubdivisionSelect(allTerms);
  renderFlashcardDeckSelect();
  renderFlashcardCustomDeckSelectors();
  renderCustomCardSelect();
  frontSel.innerHTML = fieldOptions.map(opt => `<option value="${escapeHTML(opt.field)}"${opt.field === flashcardState.frontField ? " selected" : ""}>${escapeHTML(opt.label)}</option>`).join("");
  backSel.innerHTML = fieldOptions.map(opt => `<option value="${escapeHTML(opt.field)}"${opt.field === flashcardState.backField ? " selected" : ""}>${escapeHTML(opt.label)}</option>`).join("");

  const s = flashcardEngine.getState();
  countersEl.textContent = `Category: ${getFlashcardCategoryLabel(s.categoryKey)} | Deck: ${getDeckLabel(s.deckId)} | Due now: ${s.counters.dueNow} | New: ${s.counters.newCards} | Learned: ${s.counters.learned}`;

  const reviewed = Number(s.today.reviewed || 0);
  const correct = Number(s.today.correct || 0);
  const accuracy = reviewed > 0 ? Math.round((correct / reviewed) * 100) : 0;
  statsEl.textContent = `Cards reviewed today: ${reviewed} | Accuracy today: ${accuracy}% | Longest streak: ${Number(s.today.longestStreak || 0)}`;

  if(!s.currentCard){
    frontText.textContent = "No cards due now.";
    backText.textContent = "Change deck, languages, or reset progress.";
    backDef.textContent = "";
    cardBtn.classList.remove("is-flipped");
    grades.classList.add("hidden");
    return;
  }

  const card = s.currentCard;
  frontText.textContent = getFlashcardFrontText(card, s.frontField);
  backText.textContent = getFlashcardBackText(card, s.backField);
  backDef.textContent = getFlashcardDefinition(card, s.backField);
  if(s.flipped){
    cardBtn.classList.add("is-flipped");
    grades.classList.remove("hidden");
  } else {
    cardBtn.classList.remove("is-flipped");
    grades.classList.add("hidden");
  }
}

function refreshFlashcardsSession(){
  if(!document.getElementById("flashcard-deck-select")) return;
  const scoped = filterTermsByDeck(
    filterTermsByCategoryAndSubdivision(buildFlashcardTerms(), flashcardState.categoryKey, flashcardState.subcategoryKey),
    flashcardState.deckId
  );
  normalizeFlashcardFieldSelection(scoped);
  flashcardEngine.startSession({
    categoryKey: flashcardState.categoryKey,
    subcategoryKey: flashcardState.subcategoryKey,
    deckId: flashcardState.deckId,
    frontField: flashcardState.frontField,
    backField: flashcardState.backField,
    shuffle: flashcardState.shuffle
  });
  renderFlashcardsUI();
}

function createCustomFlashcardDeck(){
  const name = String(window.prompt("Custom deck name:", "My deck") || "").trim();
  if(!name) return null;
  const deck = appStorage.createDeck({ name, termIds: [] });
  flashcardState.deckId = `custom:${deck.id}`;
  return deck;
}

function renameCustomFlashcardDeck(deckId){
  const id = String(deckId || "");
  if(!id) return;
  const row = getCustomDeckRows().find(d => d && d.id === id);
  if(!row) return;
  const name = String(window.prompt("Rename deck:", row.name || "Custom deck") || "").trim();
  if(!name) return;
  appStorage.updateDeck(id, { name });
}

function deleteCustomFlashcardDeck(deckId){
  const id = String(deckId || "");
  if(!id) return;
  const row = getCustomDeckRows().find(d => d && d.id === id);
  if(!row) return;
  if(!confirm(`Delete deck "${row.name}" and all its custom cards?`)) return;
  appStorage.deleteDeck(id);
  if(flashcardState.deckId === `custom:${id}`) flashcardState.deckId = "all";
}

function addCurrentCardToCustomDeck(){
  const card = flashcardState.currentCard;
  if(!card) return;
  let deckId = flashcardState.deckId;
  if(!String(deckId || "").startsWith("custom:")){
    const decks = getCustomDeckRows();
    if(decks.length === 0){
      const created = createCustomFlashcardDeck();
      if(!created) return;
      deckId = `custom:${created.id}`;
    } else {
      deckId = `custom:${decks[0].id}`;
      flashcardState.deckId = deckId;
    }
  }
  if(!String(deckId).startsWith("custom:")) return;
  const id = String(deckId).slice("custom:".length);
  const hit = getCustomDeckRows().find(d => d && d.id === id);
  if(!hit) return;
  const set = new Set(hit.termIds || []);
  set.add(card.termId);
  appStorage.updateDeck(id, { termIds: [...set] });
  renderFlashcardsUI();
}

function initFlashcardsUI(){
  if(!document.getElementById("flashcard-deck-select")) return;
  const categorySel = document.getElementById("flashcard-category-select");
  const subcategorySel = document.getElementById("flashcard-subcategory-select");
  const deckSel = document.getElementById("flashcard-deck-select");
  const frontSel = document.getElementById("flashcard-front-lang");
  const backSel = document.getElementById("flashcard-back-lang");
  const cardBtn = document.getElementById("flashcard-card");
  const grades = document.getElementById("flashcard-grades");
  const manageDeckSel = document.getElementById("flashcard-manage-deck-select");
  const customDeckSel = document.getElementById("flashcard-custom-card-deck");
  const customCardSel = document.getElementById("flashcard-custom-card-select");

  if(categorySel){
    categorySel.addEventListener("change", ()=>{
      flashcardState.categoryKey = categorySel.value || "all";
      flashcardState.subcategoryKey = "all";
      refreshFlashcardsSession();
    });
  }
  if(subcategorySel){
    subcategorySel.addEventListener("change", ()=>{
      flashcardState.subcategoryKey = subcategorySel.value || "all";
      refreshFlashcardsSession();
    });
  }
  if(deckSel){
    deckSel.addEventListener("change", ()=>{
      flashcardState.deckId = deckSel.value;
      refreshFlashcardsSession();
    });
  }
  if(frontSel){
    frontSel.addEventListener("change", ()=>{
      flashcardState.frontField = frontSel.value;
      refreshFlashcardsSession();
    });
  }
  if(backSel){
    backSel.addEventListener("change", ()=>{
      flashcardState.backField = backSel.value;
      refreshFlashcardsSession();
    });
  }
  if(cardBtn){
    cardBtn.addEventListener("click", ()=>{
      flashcardEngine.flipCurrent();
      renderFlashcardsUI();
    });
  }
  if(grades){
    grades.addEventListener("click", (event)=>{
      const btn = event.target instanceof Element ? event.target.closest("[data-grade]") : null;
      if(!btn) return;
      const grade = btn.getAttribute("data-grade");
      if(!grade) return;
      flashcardEngine.gradeCurrent(grade);
      renderFlashcardsUI();
    });
  }

  if(manageDeckSel){
    manageDeckSel.addEventListener("change", ()=>{
      const id = String(manageDeckSel.value || "");
      if(customDeckSel && id) customDeckSel.value = id;
      renderCustomCardSelect();
    });
  }
  if(customDeckSel){
    customDeckSel.addEventListener("change", ()=> renderCustomCardSelect());
  }
  if(customCardSel){
    customCardSel.addEventListener("change", ()=> loadCustomCardEditor(customCardSel.value));
  }

  on("flashcard-shuffle", "click", ()=>{
    flashcardState.shuffle = !flashcardState.shuffle;
    refreshFlashcardsSession();
  });
  on("flashcard-reset-progress", "click", ()=>{
    if(confirm("Reset progress for this deck and language pair?")){
      flashcardEngine.resetCurrentDeckProgress();
      renderFlashcardsUI();
    }
  });
  on("flashcard-add-star", "click", ()=> addCurrentFlashcardToStarred());
  on("flashcard-create-custom", "click", ()=>{
    const created = createCustomFlashcardDeck();
    if(created){
      setFlashcardCustomMessage(`Deck "${created.name}" created.`);
      refreshFlashcardsSession();
    }
  });
  on("flashcard-add-custom", "click", ()=> addCurrentCardToCustomDeck());

  on("flashcard-deck-create", "click", ()=>{
    const created = createCustomFlashcardDeck();
    if(created){
      setFlashcardCustomMessage(`Deck "${created.name}" created.`);
      refreshFlashcardsSession();
    }
  });
  on("flashcard-deck-rename", "click", ()=>{
    const id = String(document.getElementById("flashcard-manage-deck-select")?.value || "");
    renameCustomFlashcardDeck(id);
    refreshFlashcardsSession();
  });
  on("flashcard-deck-delete", "click", ()=>{
    const id = String(document.getElementById("flashcard-manage-deck-select")?.value || "");
    deleteCustomFlashcardDeck(id);
    clearCustomCardEditor();
    refreshFlashcardsSession();
  });
  on("flashcard-deck-export-file", "click", async ()=>{
    const id = String(document.getElementById("flashcard-manage-deck-select")?.value || "");
    if(!id){
      setFlashcardCustomMessage("Select a deck first.");
      return;
    }
    const doc = buildDeckExportDocument(id);
    if(!doc){
      setFlashcardCustomMessage("Deck not found.");
      return;
    }
    const fileName = `deck_${toFileSafeName(doc.name, "deck")}_${dateStampYmd()}.mdjlf_deck.json`;
    try{
      await saveJsonToFile({ suggestedName: fileName, data: doc });
      setFlashcardCustomMessage(`Deck "${doc.name}" saved to file.`);
    }catch(e){
      setFlashcardCustomMessage(`Save failed: ${e.message || e}`);
    }
  });
  on("flashcard-deck-import-file", "click", async ()=>{
    try{
      const loaded = await loadJsonFromFile();
      if(!loaded) return;
      const importedDeckId = importDeckDocument(loaded.parsed);
      clearCustomCardEditor();
      refreshFlashcardsSession();
      const manageSel = document.getElementById("flashcard-manage-deck-select");
      if(manageSel) manageSel.value = importedDeckId;
      const cardDeckSel = document.getElementById("flashcard-custom-card-deck");
      if(cardDeckSel) cardDeckSel.value = importedDeckId;
      renderCustomCardSelect();
      const deck = getCustomDeckRows().find(d => d && d.id === importedDeckId);
      setFlashcardCustomMessage(`Imported deck "${deck ? deck.name : importedDeckId}".`);
    }catch(e){
      setFlashcardCustomMessage(`Import failed: ${e.message || e}`);
    }
  });
  on("flashcard-custom-new", "click", ()=>{
    clearCustomCardEditor();
    setFlashcardCustomMessage("");
  });
  on("flashcard-custom-save", "click", ()=> saveCustomCardFromEditor());
  on("flashcard-custom-delete", "click", ()=> deleteCustomCardFromEditor());
  on("flashcard-custom-import-btn", "click", async ()=>{
    const fileInput = document.getElementById("flashcard-custom-import-file");
    const deckId = String(document.getElementById("flashcard-custom-card-deck")?.value || "");
    const file = fileInput && fileInput.files ? fileInput.files[0] : null;
    if(!deckId){
      setFlashcardCustomMessage("Select a destination deck first.");
      return;
    }
    if(!file){
      setFlashcardCustomMessage("Choose CSV file first.");
      return;
    }
    try{
      const txt = await file.text();
      const inserted = importCustomCardsCsv(txt, deckId);
      setFlashcardCustomMessage(`Imported ${inserted} cards.`);
      refreshFlashcardsSession();
      if(fileInput) fileInput.value = "";
    }catch(e){
      setFlashcardCustomMessage(`Import failed: ${e.message || e}`);
    }
  });
}

const FLASHCARD_MIGRATION_KEY = "flashcards/idb_migrated_v1";
const FLASHCARD_GUEST_STORE_KEY = "flashcards/guest_store_v1";

function createProfileBackedStorage(){
  let ready = false;
  const guest = {
    decks: [],
    cards: [],
    scheduling: {}
  };

  function generateId(prefix){
    if(typeof crypto !== "undefined" && crypto && typeof crypto.randomUUID === "function"){
      return `${prefix}${crypto.randomUUID()}`;
    }
    return `${prefix}${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  }

  function nowTs(){
    return nowIso();
  }

  function ensureReady(){
    if(!ready) throw new Error("Storage not initialized");
  }

  function normalizeGuestSnapshot(raw){
    const next = raw && typeof raw === "object" ? raw : {};
    return {
      decks: Array.isArray(next.decks) ? next.decks.filter(Boolean) : [],
      cards: Array.isArray(next.cards) ? next.cards.filter(Boolean) : [],
      scheduling: next.scheduling && typeof next.scheduling === "object" ? next.scheduling : {}
    };
  }

  function saveGuest(){
    writeJsonLS(FLASHCARD_GUEST_STORE_KEY, {
      decks: guest.decks,
      cards: guest.cards,
      scheduling: guest.scheduling
    });
  }

  function getProfileDeckMap(){
    userProfile = ensureProfileShape(userProfile);
    if(!userProfile.flashcards.decks || typeof userProfile.flashcards.decks !== "object"){
      userProfile.flashcards.decks = {};
    }
    return userProfile.flashcards.decks;
  }

  function getProfileCardMap(){
    userProfile = ensureProfileShape(userProfile);
    if(!userProfile.flashcards.cards || typeof userProfile.flashcards.cards !== "object"){
      userProfile.flashcards.cards = {};
    }
    return userProfile.flashcards.cards;
  }

  function getProfileScheduleMap(){
    userProfile = ensureProfileShape(userProfile);
    if(!userProfile.flashcards.schedule || typeof userProfile.flashcards.schedule !== "object"){
      userProfile.flashcards.schedule = {};
    }
    return userProfile.flashcards.schedule;
  }

  function getDeckRows(){
    if(isProfileSessionActive()){
      return Object.values(getProfileDeckMap()).map(deepClone);
    }
    return guest.decks.map(deepClone);
  }

  function getCardRows(){
    if(isProfileSessionActive()){
      return Object.values(getProfileCardMap()).map(deepClone);
    }
    return guest.cards.map(deepClone);
  }

  function getScheduleMap(){
    if(isProfileSessionActive()){
      return deepClone(getProfileScheduleMap());
    }
    return deepClone(guest.scheduling);
  }

  function markDeckSave(){
    if(isProfileSessionActive()){
      markProfileDirty();
      saveUserProfileNow("save_deck");
    } else {
      saveGuest();
    }
  }

  return {
    async init(){
      if(ready) return;
      const loaded = normalizeGuestSnapshot(readJsonLS(FLASHCARD_GUEST_STORE_KEY, null));
      guest.decks = loaded.decks;
      guest.cards = loaded.cards;
      guest.scheduling = loaded.scheduling;
      ready = true;
    },
    getDecksSync(){
      ensureReady();
      return getDeckRows();
    },
    getCardsSync(){
      ensureReady();
      return getCardRows();
    },
    getCardsByDeckSync(deckId){
      ensureReady();
      const id = String(deckId || "");
      return getCardRows().filter(c => String(c && c.deckId || "") === id);
    },
    getSchedulingRecordSync(key){
      ensureReady();
      const k = String(key || "");
      const map = getScheduleMap();
      return map[k] ? deepClone(map[k]) : null;
    },
    getSchedulingMapSync(){
      ensureReady();
      return getScheduleMap();
    },
    createDeck({ id, name, termIds = [] }){
      ensureReady();
      const ts = nowTs();
      const row = {
        id: String(id || generateId("deck:")),
        name: String(name || "").trim() || "Custom deck",
        termIds: Array.isArray(termIds) ? [...new Set(termIds.map(x => String(x || "").trim()).filter(Boolean))] : [],
        createdAt: ts,
        updatedAt: ts
      };
      if(isProfileSessionActive()){
        const decks = getProfileDeckMap();
        decks[row.id] = row;
      } else {
        guest.decks = guest.decks.filter(d => String(d && d.id || "") !== row.id);
        guest.decks.unshift(row);
      }
      markDeckSave();
      return deepClone(row);
    },
    updateDeck(deckId, patch){
      ensureReady();
      const id = String(deckId || "");
      const ts = nowTs();
      if(isProfileSessionActive()){
        const decks = getProfileDeckMap();
        const cur = decks[id];
        if(!cur) return null;
        const next = {
          ...cur,
          ...(patch || {}),
          id,
          name: String((patch && patch.name) || cur.name || "Custom deck").trim() || "Custom deck",
          termIds: Array.isArray((patch && patch.termIds) || cur.termIds)
            ? [...new Set(((patch && patch.termIds) || cur.termIds).map(x => String(x || "").trim()).filter(Boolean))]
            : [],
          updatedAt: ts
        };
        decks[id] = next;
        markDeckSave();
        return deepClone(next);
      }
      const idx = guest.decks.findIndex(d => String(d && d.id || "") === id);
      if(idx < 0) return null;
      const cur = guest.decks[idx];
      const next = {
        ...cur,
        ...(patch || {}),
        id,
        name: String((patch && patch.name) || cur.name || "Custom deck").trim() || "Custom deck",
        termIds: Array.isArray((patch && patch.termIds) || cur.termIds)
          ? [...new Set(((patch && patch.termIds) || cur.termIds).map(x => String(x || "").trim()).filter(Boolean))]
          : [],
        updatedAt: ts
      };
      guest.decks[idx] = next;
      saveGuest();
      return deepClone(next);
    },
    deleteDeck(deckId){
      ensureReady();
      const id = String(deckId || "");
      if(isProfileSessionActive()){
        const decks = getProfileDeckMap();
        if(!decks[id]) return false;
        delete decks[id];
        const cards = getProfileCardMap();
        for(const key of Object.keys(cards)){
          if(String(cards[key] && cards[key].deckId || "") === id){
            delete cards[key];
          }
        }
        const sched = getProfileScheduleMap();
        for(const key of Object.keys(sched)){
          const row = sched[key];
          if(String(row && row.deckId || "").includes(id) || String(key || "").startsWith(`custom:${id}::`) || String(key || "").startsWith(`${id}::`)){
            delete sched[key];
          }
        }
        markDeckSave();
        return true;
      }
      const hit = guest.decks.some(d => String(d && d.id || "") === id);
      if(!hit) return false;
      guest.decks = guest.decks.filter(d => String(d && d.id || "") !== id);
      guest.cards = guest.cards.filter(c => String(c && c.deckId || "") !== id);
      Object.keys(guest.scheduling).forEach(key => {
        const row = guest.scheduling[key];
        if(String(row && row.deckId || "").includes(id) || String(key || "").startsWith(`custom:${id}::`) || String(key || "").startsWith(`${id}::`)){
          delete guest.scheduling[key];
        }
      });
      saveGuest();
      return true;
    },
    upsertCard(card){
      ensureReady();
      const ts = nowTs();
      const row = {
        id: String((card && card.id) || generateId("card:")),
        deckId: String((card && card.deckId) || ""),
        frontText: String((card && card.frontText) || "").trim(),
        backText: String((card && card.backText) || "").trim(),
        notes: String((card && card.notes) || "").trim(),
        tags: Array.isArray(card && card.tags) ? [...new Set(card.tags.map(x => String(x || "").trim()).filter(Boolean))] : [],
        createdAt: String((card && card.createdAt) || ts),
        updatedAt: ts
      };
      if(isProfileSessionActive()){
        const cards = getProfileCardMap();
        cards[row.id] = row;
        markProfileDirty();
      } else {
        const idx = guest.cards.findIndex(c => String(c && c.id || "") === row.id);
        if(idx >= 0) guest.cards[idx] = row;
        else guest.cards.unshift(row);
        saveGuest();
      }
      return deepClone(row);
    },
    deleteCard(cardId){
      ensureReady();
      const id = String(cardId || "");
      if(isProfileSessionActive()){
        const cards = getProfileCardMap();
        if(!cards[id]) return false;
        delete cards[id];
        const sched = getProfileScheduleMap();
        Object.keys(sched).forEach(key => {
          if(String(key || "").includes(`::customcard:${id}`)) delete sched[key];
        });
        markProfileDirty();
        return true;
      }
      const hit = guest.cards.some(c => String(c && c.id || "") === id);
      if(!hit) return false;
      guest.cards = guest.cards.filter(c => String(c && c.id || "") !== id);
      Object.keys(guest.scheduling).forEach(key => {
        if(String(key || "").includes(`::customcard:${id}`)) delete guest.scheduling[key];
      });
      saveGuest();
      return true;
    },
    upsertScheduling(record){
      ensureReady();
      const key = String((record && record.key) || "").trim();
      if(!key) return null;
      const row = {
        ...(record || {}),
        key,
        updatedAt: nowTs()
      };
      if(isProfileSessionActive()){
        const sched = getProfileScheduleMap();
        sched[key] = row;
        markProfileDirty();
      } else {
        guest.scheduling[key] = row;
        saveGuest();
      }
      return deepClone(row);
    },
    removeSchedulingByPrefix(prefix){
      ensureReady();
      const p = String(prefix || "");
      if(!p) return 0;
      let removed = 0;
      if(isProfileSessionActive()){
        const sched = getProfileScheduleMap();
        Object.keys(sched).forEach(key => {
          if(String(key || "").startsWith(p)){
            delete sched[key];
            removed += 1;
          }
        });
        if(removed) markProfileDirty();
        return removed;
      }
      Object.keys(guest.scheduling).forEach(key => {
        if(String(key || "").startsWith(p)){
          delete guest.scheduling[key];
          removed += 1;
        }
      });
      if(removed) saveGuest();
      return removed;
    },
    dumpSnapshot(){
      ensureReady();
      return {
        decks: this.getDecksSync(),
        cards: this.getCardsSync(),
        scheduling: this.getSchedulingMapSync()
      };
    }
  };
}

const appStorage = createProfileBackedStorage();
flashcardState.editingCustomCardId = null;

async function migrateLegacyFlashcardData(){
  if(localStorage.getItem(FLASHCARD_MIGRATION_KEY) === "1") return;
  const hasData = appStorage.getDecksSync().length > 0 || appStorage.getCardsSync().length > 0 || Object.keys(appStorage.getSchedulingMapSync() || {}).length > 0;
  if(hasData){
    localStorage.setItem(FLASHCARD_MIGRATION_KEY, "1");
    return;
  }
  const oldDecks = readJsonLS(FLASHCARD_CUSTOM_DECKS_KEY, { items: [] }) || { items: [] };
  for(const deck of (oldDecks.items || [])){
    if(!deck || !deck.id) continue;
    appStorage.createDeck({
      id: deck.id,
      name: deck.name || "Custom deck",
      termIds: Array.isArray(deck.termIds) ? deck.termIds : []
    });
  }
  const oldSchedule = readJsonLS(FLASHCARD_SCHEDULE_KEY, { records: {} }) || { records: {} };
  for(const [key, value] of Object.entries(oldSchedule.records || {})){
    appStorage.upsertScheduling({
      ...(value || {}),
      key,
      deckId: String(key).split("::")[0] || ""
    });
  }
  localStorage.setItem(FLASHCARD_MIGRATION_KEY, "1");
}

function readCustomDecks(){
  return { items: appStorage.getDecksSync() };
}

function writeCustomDecks(data){
  const rows = Array.isArray(data && data.items) ? data.items : [];
  const existing = appStorage.getDecksSync();
  const incomingById = new Map(rows.filter(x => x && x.id).map(x => [String(x.id), x]));
  for(const row of existing){
    if(!incomingById.has(String(row.id))) appStorage.deleteDeck(row.id);
  }
  for(const row of rows){
    if(!row || !row.id) continue;
    const hit = existing.find(d => d && d.id === row.id);
    if(hit){
      appStorage.updateDeck(row.id, {
        name: row.name || hit.name || "Custom deck",
        termIds: Array.isArray(row.termIds) ? row.termIds : hit.termIds
      });
    } else {
      appStorage.createDeck({
        id: row.id,
        name: row.name || "Custom deck",
        termIds: Array.isArray(row.termIds) ? row.termIds : []
      });
    }
  }
}

function buildQuizExportDocument(row){
  return {
    schemaVersion: 1,
    type: "quiz",
    id: String(row.quizId || genId("quiz:")),
    name: String(row.name || "Quiz"),
    description: String(row.description || ""),
    createdAt: String(row.createdAt || new Date().toISOString()),
    updatedAt: String(row.updatedAt || new Date().toISOString()),
    settings: {
      type: String(row.type || "multiple_choice"),
      fromField: String(row.fromField || "english_translation"),
      toField: String(row.toField || "latin_translation")
    },
    selectedTermIds: Array.isArray(row.termIds) ? row.termIds : [],
    filters: row.filters || { includeCategories: [], excludeCategories: [], onlyWithDefinitions: false }
  };
}

function buildDeckExportDocument(deckId){
  const id = String(deckId || "");
  const deck = getCustomDeckRows().find(d => d && d.id === id);
  if(!deck) return null;
  const cards = appStorage.getCardsByDeckSync(id);
  return {
    schemaVersion: 1,
    type: "deck",
    id,
    name: String(deck.name || "Custom deck"),
    createdAt: String(deck.createdAt || new Date().toISOString()),
    updatedAt: String(deck.updatedAt || new Date().toISOString()),
    cards: cards.map(card => ({
      id: String(card.id || ""),
      front: String(card.frontText || ""),
      back: String(card.backText || ""),
      notes: String(card.notes || ""),
      tags: Array.isArray(card.tags) ? card.tags : [],
      createdAt: String(card.createdAt || new Date().toISOString()),
      updatedAt: String(card.updatedAt || new Date().toISOString())
    }))
  };
}

function importDeckDocument(doc){
  const parsed = normalizeImportedDeckDoc(doc);
  const deckRows = getCustomDeckRows();
  const existingDeck = deckRows.find(d => d && d.id === parsed.id);
  let targetDeckId = parsed.id;
  let preserveCardIds = true;

  if(existingDeck){
    const overwrite = confirm(`Deck "${parsed.name}" already exists. Press OK to overwrite, Cancel to duplicate.`);
    if(overwrite){
      for(const card of appStorage.getCardsByDeckSync(existingDeck.id)){
        appStorage.deleteCard(card.id);
      }
      appStorage.updateDeck(existingDeck.id, { name: parsed.name });
      targetDeckId = existingDeck.id;
      preserveCardIds = true;
    } else {
      const created = appStorage.createDeck({ name: `${parsed.name} (copy)`, termIds: [] });
      targetDeckId = created.id;
      preserveCardIds = false;
    }
  } else {
    appStorage.createDeck({ id: parsed.id, name: parsed.name, termIds: [] });
    targetDeckId = parsed.id;
    preserveCardIds = true;
  }

  const allCards = appStorage.getCardsSync();
  const cardsInTarget = new Set(appStorage.getCardsByDeckSync(targetDeckId).map(c => String(c.id || "")));
  for(const card of parsed.cards){
    let cardId = preserveCardIds ? String(card.id || "") : "";
    if(!cardId){
      cardId = genId("card:");
    } else {
      const existingCard = allCards.find(c => c && String(c.id || "") === cardId);
      const safeToReuse = !existingCard || cardsInTarget.has(cardId);
      if(!safeToReuse) cardId = genId("card:");
    }
    appStorage.upsertCard({
      id: cardId,
      deckId: targetDeckId,
      frontText: card.frontText,
      backText: card.backText,
      notes: card.notes || "",
      tags: card.tags || [],
      createdAt: card.createdAt,
      updatedAt: card.updatedAt
    });
  }

  return targetDeckId;
}

function getFlashcardScheduleKey(termId, frontField, backField, deckId){
  return `${deckId}::${frontField}->${backField}::${termId}`;
}

function getFlashcardRecord(termId, frontField, backField, deckId){
  return appStorage.getSchedulingRecordSync(getFlashcardScheduleKey(termId, frontField, backField, deckId));
}

function setFlashcardRecord(termId, frontField, backField, deckId, record){
  appStorage.upsertScheduling({
    ...(record || {}),
    key: getFlashcardScheduleKey(termId, frontField, backField, deckId),
    deckId: String(deckId || "")
  });
}

function removeFlashcardDeckProgress(frontField, backField, deckId){
  const prefix = `${deckId}::${frontField}->${backField}::`;
  appStorage.removeSchedulingByPrefix(prefix);
}

function getFlashcardCustomCards(){
  return appStorage.getCardsSync();
}

function getCustomDeckRows(){
  return appStorage.getDecksSync();
}

function getDeckLabel(deckId){
  if(deckId === "all") return "All terms";
  if(deckId === "starred") return "Starred terms";
  if(deckId === "wrong") return "Wrong terms (review list)";
  if(String(deckId || "").startsWith("custom:")){
    const id = String(deckId).slice("custom:".length);
    const hit = getCustomDeckRows().find(d => d && d.id === id);
    return hit ? `Custom deck: ${hit.name}` : "Custom deck";
  }
  return "Deck";
}

function buildFlashcardTerms(){
  const terms = [];
  for(const row of medicalTerms){
    const english = getEquivalentLanguageValue(row, "english_translation");
    const german = getEquivalentLanguageValue(row, "german_translation");
    const slovak = getEquivalentLanguageValue(row, "slovak_translation");
    const latin = getEquivalentLanguageValue(row, "latin_translation");
    const termId = makeBaseTermId(row, english || german || slovak || latin, latin || english || german || slovak);
    terms.push({
      ...(row || {}),
      termId,
      english_translation: english,
      german_translation: german,
      slovak_translation: slovak,
      latin_translation: latin,
      english_definition: String(row.english_definition || "").trim(),
      german_definition: String(row.german_definition || "").trim(),
      slovak_definition: String(row.slovak_definition || "").trim(),
      notes: String(row.notes || "").trim(),
      sourceType: "base",
      sourceDataset: row.__dataset || "",
      __group: row.__group || "",
      __dataset: row.__dataset || "",
      __datasetLabel: row.__datasetLabel || "",
      __sourceLabel: row.__sourceLabel || "",
      __sourcePath: row.__sourcePath || "",
      __headers: Array.isArray(row.__headers) ? row.__headers.slice() : [],
      baseTermKey: termId,
      userTermId: null
    });
  }
  for(const row of getLocalTerms()){
    const english = String((row && row.english) || "").trim();
    const german = String((row && row.german) || "").trim();
    const slovak = String((row && row.slovak) || "").trim();
    const latin = String((row && row.latin) || "").trim();
    terms.push({
      ...(row || {}),
      termId: getUserTermId(row),
      english_translation: english,
      german_translation: german,
      slovak_translation: slovak,
      latin_translation: latin,
      english_definition: String((row && row.notes) || "").trim(),
      german_definition: "",
      slovak_definition: "",
      notes: String((row && row.notes) || "").trim(),
      sourceType: "user",
      sourceDataset: "manual_entry",
      __group: "manual_entry",
      __dataset: "manual_entry",
      __datasetLabel: "Manual entries",
      __sourceLabel: "Manual entries",
      __sourcePath: "",
      __headers: ["english", "german", "slovak", "latin", "notes"],
      baseTermKey: null,
      userTermId: (row && row.id) || null
    });
  }
  for(const card of getFlashcardCustomCards()){
    const front = String(card.frontText || "").trim();
    const back = String(card.backText || "").trim();
    if(!front || !back) continue;
    terms.push({
      termId: `customcard:${card.id}`,
      customCardId: card.id,
      customDeckId: card.deckId,
      frontText: front,
      backText: back,
      english_translation: front,
      german_translation: front,
      slovak_translation: front,
      latin_translation: front,
      english_definition: String(card.notes || "").trim(),
      german_definition: "",
      slovak_definition: "",
      notes: [String(card.notes || "").trim(), Array.isArray(card.tags) ? card.tags.join(", ") : ""].filter(Boolean).join(" | "),
      sourceType: "custom",
      sourceDataset: "custom_cards",
      __group: "custom",
      __dataset: "custom_cards",
      __datasetLabel: "Custom cards",
      __sourceLabel: "Custom cards",
      __sourcePath: "",
      __headers: ["frontText", "backText", "notes"],
      baseTermKey: null,
      userTermId: null
    });
  }
  return terms;
}

function filterTermsByDeck(terms, deckId){
  if(deckId === "all") return terms.slice();
  if(deckId === "starred"){
    return terms.filter(term => progressStore.isStarred(term.termId));
  }
  if(deckId === "wrong"){
    const review = getLocalReview();
    const wanted = new Set();
    for(const row of review){
      if(row && row.user_term_id) wanted.add(`user:${row.user_term_id}`);
      if(row && row.base_term_key) wanted.add(String(row.base_term_key));
    }
    return terms.filter(term => wanted.has(term.termId));
  }
  if(String(deckId || "").startsWith("custom:")){
    const id = String(deckId).slice("custom:".length);
    const hit = getCustomDeckRows().find(d => d && d.id === id);
    const ids = new Set((hit && hit.termIds) || []);
    return terms.filter(term => ids.has(term.termId) || String(term.customDeckId || "") === id);
  }
  return terms.slice();
}

function filterTermsByLanguages(terms, frontField, backField){
  return terms.filter(term => {
    if(term.sourceType === "custom"){
      return !!String(term.frontText || "").trim() && !!String(term.backText || "").trim();
    }
    const front = String(term[frontField] || "").trim();
    const back = String(term[backField] || "").trim();
    return !!front && !!back;
  });
}

function getFlashcardFrontText(card, frontField){
  if(!card) return "";
  if(card.sourceType === "custom") return String(card.frontText || "");
  return String(card[frontField] || "");
}

function getFlashcardBackText(card, backField){
  if(!card) return "";
  if(card.sourceType === "custom") return String(card.backText || "");
  return String(card[backField] || "");
}

function getFlashcardDefinition(card, backField){
  if(!card) return "";
  if(card.sourceType === "custom") return card.notes || "";
  if(backField === "english_translation") return card.english_definition || card.notes || "";
  if(backField === "german_translation") return card.german_definition || card.notes || "";
  if(backField === "slovak_translation") return card.slovak_definition || card.notes || "";
  return card.notes || card.english_definition || "";
}

function shuffle(arr){
  for(let i=arr.length-1;i>0;i--){
    const j=Math.floor(Math.random()*(i+1));
    [arr[i],arr[j]]=[arr[j],arr[i]];
  }
}

const DATASET_ADAPTERS = [
  { key: "clinical_correlations", label: "Clinical correlations", file: "anatomy/clinical_correlations_flat.csv", idColumn: "id", columns: {
    en: ["subject_name"], definition: ["answer"], notes: ["exam_traps"], category: ["category"],
    system: ["relation_type"], course_tags: ["course_tags"]
  }},
  { key: "diagnostic_methods", label: "Diagnostic methods", file: "terminology/diagnostic_methods.csv", idColumn: "id", columns: {
    en: ["english_term"], de: ["german_term"], sk: ["slovak_term"], la: ["latin_term"],
    abbreviation: ["abbreviation"], definition: ["what_it_is"], notes: ["notes"]
  }},
  { key: "disease_and_symptoms", label: "Diseases and symptoms", file: "terminology/disease_and_symptoms.csv", idColumn: "id", columns: {
    en: ["english_term"], de: ["german_term"], sk: ["slovak_term"], la: ["latin_term"],
    definition: ["definition_short"], notes: ["notes"]
  }},
  { key: "lab_parameters", label: "Laboratory parameters", file: "terminology/lab_parameters.csv", idColumn: "id", columns: {
    en: ["english_term"], de: ["german_term"], sk: ["slovak_term"],
    abbreviation: ["abbreviation"], analyte: ["analyte"], system: ["system"], sample_type: ["sample_type"],
    normal_range: ["normal_range"], units: ["units"], physiological_role: ["physiological_role"],
    causes_of_increase: ["causes_of_increase"], causes_of_decrease: ["causes_of_decrease"], clinical_use: ["clinical_use"],
    definition: ["physiological_role", "clinical_use"], notes: ["notes"]
  }},
  { key: "latin_abbreviations", label: "Latin abbreviations", file: "terminology/latin/latin_abbreviations.csv", idColumn: null, columns: {
    en: ["english_translation"], de: ["german_translation"], sk: ["slovak_translation"],
    abbreviation: ["abbreviation"], full_form: ["full_form"], definition: ["full_form"]
  }},
  { key: "latin_greek", label: "Latin-Greek", file: "terminology/latin/latin_greek.csv", idColumn: null, columns: {
    en: ["english_translation"], de: ["german_translation"], sk: ["slovak_translation"], la: ["latin_translation"], gr: ["greek_translation"],
    latin_term: ["latin_translation"], definition: ["english_translation"]
  }},
  { key: "latin_remedies", label: "Latin remedies", file: "terminology/latin/latin_remedies.csv", idColumn: null, columns: {
    en: ["english_description"], de: ["german_description"], sk: ["slovak_description"], la: ["name"],
    latin_term: ["name"], def_en: ["english_description"], def_de: ["german_description"], def_sk: ["slovak_description"], definition: ["english_description"]
  }},
  { key: "latin_units", label: "Latin units", file: "terminology/latin/latin_units.csv", idColumn: "unit_number", columns: {
    unit_name: ["unit_name"],
    en: ["english_translation"], de: ["german_translation"], sk: ["slovak_translation"], la: ["latin_term"],
    latin_term: ["latin_term"], latin_genitive: ["latin_genitive"], latin_gender: ["gender"], part_of_speech: ["part_of_speech"],
    def_en: ["english_definition"], def_de: ["german_definition"], def_sk: ["slovak_definition"], definition: ["english_definition"]
  }},
  { key: "microorganisms", label: "Microorganisms", file: "terminology/microorganisms.csv", idColumn: "id", columns: {
    en: ["common_english_name"], de: ["german_name"], sk: ["slovak_name"], la: ["scientific_name"],
    latin_term: ["scientific_name"], definition: ["diseases_caused", "diagnostics_key"], notes: ["notes"]
  }},
  { key: "physiology", label: "Physiology", file: "terminology/physiology.csv", idColumn: "id", columns: {
    en: ["process_name_en"], de: ["process_name_de"], sk: ["process_name_sk"],
    definition: ["definition_short"], notes: ["notes"]
  }},
  { key: "procedures", label: "Procedures", file: "terminology/procedures.csv", idColumn: "id", columns: {
    en: ["english_term"], de: ["german_term"], sk: ["slovak_term"], la: ["latin_term"],
    definition: ["what_it_is"], notes: ["notes"]
  }}
];

function hasCols(row, colsArray){
  return (colsArray || []).every(col => {
    const key = String(col || "").trim();
    return !!key && String((row && row[key]) || "").trim().length > 0;
  });
}

const FLASHCARDS_V2_PROGRESS_PREFIX = "flashcards/v2/progress/";

const flashcardsV2State = {
  adapters: [],
  adapterByKey: new Map(),
  allTerms: [],
  loaded: false,
  query: {
    domains: [],
    subdivision1: [],
    subdivision2: [],
    subdivision3: [],
    frontFieldKey: "",
    frontFieldSecondaryKey: "",
    backFieldKey: "",
    backFieldSecondaryKey: "",
    only: "random",
    reviewMode: "smart",
    limit: 20
  },
  session: {
    deck: [],
    index: 0,
    revealed: false,
    completed: false,
    completedCount: 0,
    initialCount: 0,
    querySnapshot: null
  }
};

function resolveAdapterColumns(spec, headers){
  const available = new Set((headers || []).map(h => String(h || "").trim()).filter(Boolean));
  const resolved = {};
  for(const [canonicalKey, aliases] of Object.entries(spec.columns || {})){
    const list = Array.isArray(aliases) ? aliases : [aliases];
    const hit = list.find(candidate => available.has(String(candidate || "").trim()));
    if(hit){
      resolved[canonicalKey] = String(hit);
    } else {
      console.warn(`[flashcards] ${spec.key}: missing mapping for "${canonicalKey}" (aliases: ${list.join(", ")})`);
    }
  }
  return resolved;
}

function getDefaultFieldCatalogForAdapter(adapter){
  const c = adapter.columns || {};
  const fields = [];
  const add = (key, label, colKey)=>{ if(c[colKey]) fields.push({ key, label, getValue: row => getTrimmed(row, c[colKey]) }); };
  const addBuild = (key, label, build)=> fields.push({ key, label, getValue: row => String(build(row, c) || "").trim() });

  if(adapter.key === "pharmacology"){
    add("name_en", "Drug name", "en");
    add("class_name", "Therapeutic class", "class_name");
    add("atc_code", "ATC code", "atc_code");
    add("mechanism", "Mechanism", "mechanism");
    add("definition", "Summary", "definition");
    return fields;
  }
  if(adapter.key === "custom_cards"){
    add("front_text", "Question / front", "front");
    add("back_text", "Answer / back", "back");
    add("notes", "Notes", "notes");
    return fields;
  }
  if(adapter.key === "anatomy_questions"){
    add("name_en", "Question", "en");
    add("definition", "Correct answer", "definition");
    add("name_la", "Correct answer (LA)", "la");
    add("name_de", "Correct answer (DE)", "de");
    add("name_sk", "Correct answer (SK)", "sk");
    add("notes", "Explanation", "notes");
    add("category", "Question type", "category");
    add("system", "Relation type", "system");
    add("course_tags", "Linked anatomy concepts", "course_tags");
    return fields;
  }

  if(adapter.key === "lab_parameters"){
    add("name_en", "Analyte / Parameter name (EN)", "en");
    add("name_de", "Analyte / Parameter name (DE)", "de");
    add("name_sk", "Analyte / Parameter name (SK)", "sk");
    add("abbreviation", "Abbreviation", "abbreviation");
    if(c.normal_range || c.units){
      addBuild("normal_range_units", "Normal range + units", (row, cols)=> [getTrimmed(row, cols.normal_range), getTrimmed(row, cols.units)].filter(Boolean).join(" "));
    }
    add("sample_type", "Sample type", "sample_type");
    add("physiological_role", "Physiological role", "physiological_role");
    add("causes_of_increase", "Causes of increase", "causes_of_increase");
    add("causes_of_decrease", "Causes of decrease", "causes_of_decrease");
    add("clinical_use", "Clinical use", "clinical_use");
    add("system", "System", "system");
    add("notes", "Notes", "notes");
    return fields;
  }
  if(adapter.key === "latin_units"){
    add("unit_name", "Unit", "unit_name");
    add("name_la", "Latin term", "la");
    add("name_en", "English translation", "en");
    add("name_de", "German translation", "de");
    add("name_sk", "Slovak translation", "sk");
    addBuild("latin_grammar", "Latin grammar", (row, cols) => [getTrimmed(row, cols.latin_genitive), getTrimmed(row, cols.latin_gender), getTrimmed(row, cols.part_of_speech)].filter(Boolean).join(" | "));
    add("definition_en", "Definition (EN)", "def_en");
    add("definition_de", "Definition (DE)", "def_de");
    add("definition_sk", "Definition (SK)", "def_sk");
    add("notes", "Notes", "notes");
    return fields;
  }
  add("name_en", "Name (EN)", "en");
  add("name_de", "Name (DE)", "de");
  add("name_sk", "Name (SK)", "sk");
  add("name_la", "Name (LA)", "la");
  add("name_gr", "Name (GR)", "gr");
  add("abbreviation", "Abbreviation", "abbreviation");
  add("full_form", "Full form", "full_form");
  add("definition", "Definition", "definition");
  add("notes", "Notes", "notes");
  if(adapter.key === "clinical_correlations"){
    add("name_en", "Clinical relation", "en");
    add("definition", "Direct answer", "definition");
    add("notes", "Exam traps", "notes");
    add("category", "Category", "category");
    add("system", "Relation type", "system");
    add("course_tags", "Course tags", "course_tags");
    return fields;
  }
  if(adapter.key === "anatomy"){
    // Region/type/system are navigation metadata, not default test targets.
    // Keep the learner-facing catalogue focused on names and meaningful anatomy content.
    add("definition", "Key features / clinical notes", "definition");
    add("notes", "Common confusions", "notes");
    add("origo", "Muscle origin", "origo");
    add("insercio", "Muscle insertion", "insercio");
    add("innervation", "Muscle innervation", "innervation");
    add("blood_supply", "Muscle blood supply", "blood_supply");
    add("movement_function", "Muscle action", "movement_function");
    addBuild("oina_summary", "Muscle OINA summary", (row, cols) => [
      getTrimmed(row, cols.origo) ? `Origin: ${getTrimmed(row, cols.origo)}` : "",
      getTrimmed(row, cols.insercio) ? `Insertion: ${getTrimmed(row, cols.insercio)}` : "",
      getTrimmed(row, cols.innervation) ? `Innervation: ${getTrimmed(row, cols.innervation)}` : "",
      getTrimmed(row, cols.blood_supply) ? `Blood supply: ${getTrimmed(row, cols.blood_supply)}` : "",
      getTrimmed(row, cols.movement_function) ? `Action: ${getTrimmed(row, cols.movement_function)}` : ""
    ].filter(Boolean).join(" | "));
  }
  return fields.filter((v, i, arr) => arr.findIndex(x => x.key === v.key) === i);
}

function getStableIdSeed(row, adapter){
  const c = adapter.columns || {};
  const keys = [c.en, c.de, c.sk, c.la, c.gr, c.abbreviation, c.full_form, c.english_name, c.muscle_english, c.muscle_latin, c.latin_term, c.definition, c.notes];
  const values = [];
  for(const key of keys){
    if(!key) continue;
    const value = String((row && row[key]) || "").trim();
    if(value) values.push(value);
  }
  if(values.length) return values.join("|");
  return Object.keys(row || {}).sort().map(k => `${k}:${String(row[k] || "").trim()}`).join("|");
}

function djb2Hash(text){
  let hash = 5381;
  const s = String(text || "");
  for(let i = 0; i < s.length; i += 1){
    hash = ((hash << 5) + hash) ^ s.charCodeAt(i);
  }
  return (hash >>> 0).toString(16);
}

function getTrimmed(row, key){
  if(!key) return "";
  return String((row && row[key]) || "").trim();
}

function pickFirstNonEmpty(row, keys){
  for(const key of (keys || [])){
    const value = getTrimmed(row, key);
    if(value) return value;
  }
  return "";
}

async function ensureFlashcardsV2DataLoaded(){
  if(flashcardsV2State.loaded){
    refreshManualStudyRows();
    return flashcardsV2State;
  }
  const adapters = [];
  const allTerms = [];

  // Anatomy study data is built directly from the same structured JSON used by
  // the Anatomy module. This removes the old terminology/anatomy.csv split and
  // the generated flat-CSV dependency, so browsing, flashcards and quizzes all
  // use one source of truth.
  try{
    await ensureAnatomyTermsLoaded();
    const anatomy = {
      key: "anatomy",
      label: "Anatomy",
      sourceFile: "anatomy/anatomy_structures_core_elaborated.json",
      columns: {
        en: "english_term", de: "german_term", sk: "slovak_term", la: "latin_term",
        latin_term: "latin_term", region: "region", category: "type",
        definition: "study_definition", notes: "common_confusions", system: "system",
        course_tags: "course_tags", exam_importance: "review_status",
        origo: "muscle_origin", insercio: "muscle_insertion", innervation: "muscle_innervation",
        blood_supply: "muscle_blood_supply", movement_function: "muscle_actions", muscle_category: "muscle_categories"
      }
    };
    const anatomyRows = buildAuthoritativeAnatomyStudyRows();
    anatomy.fieldCatalog = getDefaultFieldCatalogForAdapter(anatomy)
      .filter(field => anatomyRows.some(row => String(field.getValue(row) || '').trim()));
    anatomy.fieldByKey = new Map(anatomy.fieldCatalog.map(field => [field.key, field]));
    adapters.push(anatomy);
    for(const row of anatomyRows){
      // Keep the v2.3 ID prefix so existing progress for this dataset survives.
      allTerms.push({ ...row, _domain: "anatomy", _id: `anatomy_structures:${row.id}` });
    }

    const anatomyQuestionRows = buildAuthoritativeAnatomyQuestionRows();
    if(anatomyQuestionRows.length){
      const anatomyQuestions = {
        key: "anatomy_questions",
        label: "Anatomy questions",
        sourceFile: "anatomy/anatomy_structures_question_bank_*.json",
        columns: {
          en: "prompt", de: "correct_answer_german", sk: "correct_answer_slovak", la: "correct_answer_latin",
          definition: "correct_answer", notes: "explanation", category: "type",
          system: "relation_type", course_tags: "concept_ids"
        }
      };
      anatomyQuestions.fieldCatalog = getDefaultFieldCatalogForAdapter(anatomyQuestions)
        .filter(field => anatomyQuestionRows.some(row => String(field.getValue(row) || '').trim()));
      anatomyQuestions.fieldByKey = new Map(anatomyQuestions.fieldCatalog.map(field => [field.key, field]));
      anatomyQuestions.hiddenFromStudyPicker = true;
      adapters.push(anatomyQuestions);
      for(const row of anatomyQuestionRows){
        const legacyPrefix = row.origin === 'graph' ? 'anatomy_question_graph' : 'anatomy_question_seed';
        allTerms.push({ ...row, _domain: "anatomy_questions", _id: `${legacyPrefix}:${row.question_id}` });
      }
    }
  }catch(error){
    console.warn("[study] Authoritative Anatomy data could not load:", error?.message || error);
  }

  for(const spec of DATASET_ADAPTERS){
    try{
      const txt = await loadBaseFile(spec.file);
      const rows = parseCSVLines(txt || "");
      if(rows.length < 2) continue;
      const parsed = rowsToObjectsWithHeaders(rows);
      const headers = (parsed.headers || []).map(h => String(h || "").trim()).filter(Boolean);
      const resolvedColumns = resolveAdapterColumns(spec, headers);
      const adapterSeed = {
        key: spec.key,
        label: spec.label,
        file: spec.file,
        idColumn: spec.idColumn || null,
        rowFilter: typeof spec.rowFilter === "function" ? spec.rowFilter : null,
        columns: resolvedColumns
      };
      const fieldCatalog = getDefaultFieldCatalogForAdapter(adapterSeed);
      const adapter = {
        ...adapterSeed,
        fieldCatalog,
        fieldByKey: new Map(fieldCatalog.map(field => [field.key, field]))
      };
      if(adapter.key === "clinical_correlations") adapter.hiddenFromStudyPicker = true;
      adapters.push(adapter);
      for(const row of (parsed.objects || [])){
        if(adapter.rowFilter && !adapter.rowFilter(row)) continue;
        const idFromColumn = adapter.idColumn ? getTrimmed(row, adapter.idColumn) : "";
        const _id = idFromColumn
          ? `${adapter.key}:${idFromColumn}`
          : `${adapter.key}:${djb2Hash(getStableIdSeed(row, adapter))}`;
        allTerms.push({
          ...row,
          _domain: adapter.key,
          _id
        });
      }
    }catch(e){
      console.warn(`[flashcards] failed loading ${spec.file}:`, e.message || e);
    }
  }

  try{
    const database = JSON.parse(await loadBaseFile("pharmacology_database_test.json"));
    const pharmacology = { key: "pharmacology", label: "Pharmacology", columns: { en: "drug_name", class_name: "class_name", atc_code: "atc_code", mechanism: "mechanism", definition: "summary" } };
    pharmacology.fieldCatalog = getDefaultFieldCatalogForAdapter(pharmacology);
    pharmacology.fieldByKey = new Map(pharmacology.fieldCatalog.map(field => [field.key, field]));
    adapters.push(pharmacology);
    for(const drug of Array.isArray(database.drugs) ? database.drugs : []){
      const name = String(drug?.names?.english?.normalized || drug?.names?.english?.source_value || "").trim();
      const drugClass = String(drug?.pharmacology?.therapeutic_class?.[0] || drug?.atc?.primary_hierarchy?.level_4?.name || "").trim();
      if(!name || !drug.id) continue;
      allTerms.push({ _id: `pharmacology:${drug.id}`, _domain: "pharmacology", _studyCategory: drugClass,
        drug_name: name, class_name: drugClass, atc_code: String(drug?.atc?.primary_code || ""),
        mechanism: String(drug?.pharmacology?.mechanisms_of_action?.[0]?.description || ""),
        summary: String(drug?.pharmacology?.summary || "") });
    }
  }catch(error){
    console.warn("[study] Pharmacology data could not load:", error);
  }

  const manual = { key: "manual_entry", label: "Saved terms", columns: { en: "english", de: "german", sk: "slovak", la: "latin", notes: "notes" } };
  manual.fieldCatalog = getDefaultFieldCatalogForAdapter(manual);
  manual.fieldByKey = new Map(manual.fieldCatalog.map(field => [field.key, field]));
  adapters.push(manual);
  const custom = { key: "custom_cards", label: "Custom cards", columns: { front: "frontText", back: "backText", notes: "notes" } };
  custom.fieldCatalog = getDefaultFieldCatalogForAdapter(custom);
  custom.fieldByKey = new Map(custom.fieldCatalog.map(field => [field.key, field]));
  adapters.push(custom);
  flashcardsV2State.adapters = adapters;
  flashcardsV2State.adapterByKey = new Map(adapters.map(adapter => [adapter.key, adapter]));
  flashcardsV2State.allTerms = allTerms;
  flashcardsV2State.loaded = true;
  refreshManualStudyRows();
  if(!flashcardsV2State.query.domains.length){
    flashcardsV2State.query.domains = adapters.length ? [adapters[0].key] : [];
  }
  return flashcardsV2State;
}

function refreshManualStudyRows(){
  flashcardsV2State.allTerms = flashcardsV2State.allTerms.filter(row => row._domain !== "manual_entry" && row._domain !== "custom_cards");
  for(const row of getLocalTerms()){
    if(row && row.id) flashcardsV2State.allTerms.push({ ...row, _domain: "manual_entry", _id: `user:${row.id}` });
  }
  for(const card of getFlashcardCustomCards()){
    if(card && card.id) flashcardsV2State.allTerms.push({ ...card, _domain: "custom_cards", _id: `customcard:${card.id}` });
  }
}

function getUserStorageKey(){
  const email = String(state.currentUserEmail || "").trim().toLowerCase();
  const user = String(state.currentUser || "").trim().toLowerCase();
  return email || user || "guest";
}

function loadProgress(userKey){
  let progress;
  if(isProfileSessionActive()){
    const bucket = userProfile.flashcards.v2_progress && typeof userProfile.flashcards.v2_progress === "object"
      ? userProfile.flashcards.v2_progress
      : {};
    progress = deepClone(bucket[String(userKey || "")] || {});
  } else {
    progress = readJsonLS(`${FLASHCARDS_V2_PROGRESS_PREFIX}${userKey}`, {}) || {};
  }
  if(!progress.__quizV1Imported){
    for(const row of Object.values(progressStore._readProgress().terms || {})){
      if(!row || !row.termId) continue;
      const item = progress[row.termId] || {};
      item.correct = Number(item.correct || 0) + Number(row.correct || 0);
      item.wrong = Number(item.wrong || 0) + Number(row.wrong || 0);
      item.reviews = Number(item.reviews || 0) + Number(row.attempts || 0);
      if(!item.lastSeen || String(row.last_seen || "") > item.lastSeen) item.lastSeen = row.last_seen || item.lastSeen || null;
      if(!item.nextReview && Number(row.wrong || 0)) item.nextReview = new Date(0).toISOString();
      progress[row.termId] = item;
    }
    progress.__quizV1Imported = true;
    saveProgress(userKey, progress);
  }
  return progress;
}

function saveProgress(userKey, progress){
  if(isProfileSessionActive()){
    if(!userProfile.flashcards.v2_progress || typeof userProfile.flashcards.v2_progress !== "object"){
      userProfile.flashcards.v2_progress = {};
    }
    userProfile.flashcards.v2_progress[String(userKey || "")] = deepClone(progress || {});
    markProfileDirty();
    return;
  }
  writeJsonLS(`${FLASHCARDS_V2_PROGRESS_PREFIX}${userKey}`, progress || {});
}

function buildDeck({ query, terms, progress, adapters }){
  return createStudyDeck({ query, terms, progress, adapters, matchesSubdivision: matchesFlashcardsSubdivision });
}

function getVisibleStudyAdapters(){
  return flashcardsV2State.adapters.filter(adapter => adapter && !adapter.hiddenFromStudyPicker);
}

function getSelectedFlashcardsDomains(){
  const root = document.getElementById("flashcards-domains");
  if(!root) return [];
  const selected = [...root.querySelectorAll('input[data-domain-key]')]
    .filter(el => el.checked)
    .map(el => String(el.getAttribute("data-domain-key") || "").trim())
    .filter(Boolean);
  return selected.includes("all") ? getVisibleStudyAdapters().map(adapter => adapter.key) : selected;
}

function renderFlashcardsDomains(){
  const root = document.getElementById("flashcards-domains");
  if(!root) return;
  const visibleAdapters = getVisibleStudyAdapters();
  const current = flashcardsV2State.query.domains[0] || (visibleAdapters[0] && visibleAdapters[0].key) || "";
  const domainSummary = document.getElementById('flashcards-domain-summary');
  const selectedAdapter = flashcardsV2State.adapterByKey.get(current);
  if(domainSummary) domainSummary.textContent = current === 'all' ? tOr('study_all_domains', 'All available domains') : selectedAdapter ? localizeDatasetLabel(selectedAdapter.key, selectedAdapter.label) : tOr('study_choose_domain', 'Choose a domain');
  root.innerHTML = visibleAdapters.map(adapter => {
    const checked = adapter.key === current ? " checked" : "";
    return `<label class="checkbox-item"><input type="radio" name="flashcards-domain" data-domain-key="${escapeHTML(adapter.key)}"${checked} /> ${escapeHTML(localizeDatasetLabel(adapter.key, adapter.label))}</label>`;
  }).join("");
  flashcardsV2State.query.domains = current ? [current] : [];
}

function getFieldOptionsForDomains(domainKeys){
  const selected = domainKeys || [];
  const byKey = new Map();
  for(const domainKey of selected){
    const adapter = flashcardsV2State.adapterByKey.get(domainKey);
    if(!adapter) continue;
    for(const field of (adapter.fieldCatalog || [])){
      const special = domainKey === 'pharmacology' ? { name_en: 'study_drug_name', class_name: 'study_therapeutic_class', atc_code: 'study_atc_code', mechanism: 'study_mechanism' }[field.key]
        : domainKey === 'custom_cards' ? { front_text: 'study_question_front', back_text: 'study_answer_back' }[field.key] : null;
      const label = special ? tOr(special, field.label) : localizeFlashcardsFieldLabel(field.key, field.label);
      const hit = byKey.get(field.key);
      if(hit) hit.domains.add(domainKey);
      else byKey.set(field.key, { key: field.key, label, domains: new Set([domainKey]) });
    }
  }
  return [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label));
}

function getPreferredStudyFields(keys, domainKey){
  const available = new Set(keys);
  const first = (...choices) => choices.find(key => available.has(key)) || keys[0] || "";
  const front = domainKey === "custom_cards" ? first("front_text") : first("name_en", "unit_name", "name_la", "abbreviation");
  const back = domainKey === "pharmacology" ? first("class_name", "definition", "atc_code")
    : domainKey === "custom_cards" ? first("back_text")
    : ["anatomy_questions", "clinical_correlations"].includes(domainKey) ? first("definition", "name_la")
    : first("name_sk", "name_la", "definition", "name_de", "class_name");
  return { front, back: back !== front ? back : keys.find(key => key !== front) || "" };
}

function getFlashcardsSubdivisionConfig(adapter){
  if(!adapter) return null;
  if(adapter.key === "latin_units"){
    return {
      level1: { key: "unit_name", label: tOr("field_unit_name", "Unit") },
      level2: null
    };
  }
  if(adapter.key === "muscles"){
    return {
      level1: { key: "region", label: tOr("muscle_search_region", "Region") },
      level2: { key: "category", label: tOr("muscle_search_category", "Category") }
    };
  }
  if(adapter.key === "anatomy"){
    return {
      progressive: true,
      level1: { key: "__study_region_major", label: tOr("study_anatomy_region", "Region") },
      level2: { key: "__study_region_part", label: tOr("study_anatomy_subregion", "Part of region") },
      level3: { key: "__study_structure_group", label: tOr("study_anatomy_structure_type", "Structure type") }
    };
  }
  if(adapter.key === "anatomy_questions"){
    return {
      level1: { key: "category", label: tOr("category", "Question type") },
      level2: null
    };
  }
  return null;
}

function uniqueSorted(values){
  return [...new Set(values.map(v => String(v || "").trim()).filter(Boolean))].sort((a, b)=>a.localeCompare(b));
}

function normalizeSubdivisionSelection(raw){
  if(Array.isArray(raw)){
    return [...new Set(raw.map(v => String(v || "").trim()).filter(Boolean))];
  }
  const value = String(raw || "").trim();
  return value ? [value] : [];
}

function subdivisionHasSelection(raw){
  return normalizeSubdivisionSelection(raw).length > 0;
}

function formatSubdivisionSelection(raw){
  return normalizeSubdivisionSelection(raw).join(", ");
}

function getChecklistSelectedValues(container){
  if(!(container instanceof HTMLElement)) return [];
  return [...container.querySelectorAll('input:checked')]
    .map(el => String(el.value || "").trim())
    .filter(Boolean);
}

function renderSubdivisionChecklist(container, options, selectedValues, onChange){
  if(!(container instanceof HTMLElement)) return;
  const values = Array.isArray(options) ? options : [];
  const selected = new Set(normalizeSubdivisionSelection(selectedValues));
  container.innerHTML = "";
  values.forEach(value => {
    const item = document.createElement("label");
    item.className = "checkbox-item";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = value;
    cb.checked = selected.has(value);
    cb.addEventListener("change", ()=>{
      if(typeof onChange === "function"){
        onChange(getChecklistSelectedValues(container));
      }
    });
    const span = document.createElement("span");
    span.textContent = value;
    item.appendChild(cb);
    item.appendChild(span);
    container.appendChild(item);
  });
}

function renderProgressiveStudyChoices(container, options, selectedValues, onChange){
  if(!(container instanceof HTMLElement)) return;
  const selected = new Set(normalizeSubdivisionSelection(selectedValues));
  container.innerHTML = "";
  (options || []).forEach(value => {
    const item = document.createElement("label");
    item.className = "checkbox-item study-taxonomy-choice";
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.value = value;
    checkbox.checked = selected.has(value);
    checkbox.addEventListener("change", ()=>{
      if(typeof onChange === "function") onChange(getChecklistSelectedValues(container));
    });
    const span = document.createElement("span");
    span.textContent = value;
    item.append(checkbox, span);
    container.appendChild(item);
  });
}

function getProgressiveSubdivisionGroups(rows, adapter, parentKey, childKey, selectedParents){
  const selected = new Set(normalizeSubdivisionSelection(selectedParents));
  const byParent = new Map();
  for(const row of (rows || [])){
    const parent = getSubdivisionRowValue(row, adapter, parentKey);
    const child = getSubdivisionRowValue(row, adapter, childKey);
    if(!parent || !child || (selected.size && !selected.has(parent))) continue;
    if(!byParent.has(parent)) byParent.set(parent, []);
    byParent.get(parent).push(child);
  }
  const parentOrder = sortStudyTaxonomyOptions(parentKey, [...byParent.keys()]);
  return parentOrder.map(parent => ({
    label: parent,
    values: sortStudyTaxonomyOptions(childKey, byParent.get(parent) || [])
  })).filter(group => group.values.length);
}

function renderProgressiveStudyGroups(container, groups, selectedValues, onChange){
  if(!(container instanceof HTMLElement)) return;
  const selected = new Set(normalizeSubdivisionSelection(selectedValues));
  container.innerHTML = "";
  (groups || []).forEach(group => {
    const section = document.createElement('div');
    section.className = 'study-taxonomy-group';
    const heading = document.createElement('div');
    heading.className = 'study-taxonomy-group-title';
    heading.textContent = group.label;
    const choices = document.createElement('div');
    choices.className = 'study-taxonomy-group-choices';
    (group.values || []).forEach(value => {
      const item = document.createElement('label');
      item.className = 'checkbox-item study-taxonomy-choice';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.value = value;
      checkbox.checked = selected.has(value);
      checkbox.addEventListener('change', ()=>{
        if(typeof onChange === 'function') onChange(getChecklistSelectedValues(container));
      });
      const span = document.createElement('span');
      span.textContent = value;
      item.append(checkbox, span);
      choices.appendChild(item);
    });
    section.append(heading, choices);
    container.appendChild(section);
  });
}

function getSubdivisionOptions(adapter, colKey, rows){
  if(String(colKey || '').startsWith('__study_')){
    return sortStudyTaxonomyOptions(colKey, (rows || []).map(row => getStudyHierarchyValue(row, colKey)));
  }
  const col = adapter && adapter.columns ? adapter.columns[colKey] : "";
  if(!col) return [];
  return uniqueSorted((rows || []).map(row => row ? row[col] : ""));
}

function getSubdivisionRowValue(row, adapter, key){
  if(String(key || '').startsWith('__study_')) return getStudyHierarchyValue(row, key);
  const col = adapter?.columns?.[key];
  return col ? String(row?.[col] || '').trim() : '';
}

function matchesFlashcardsSubdivision(row, adapter, query){
  const cfg = getFlashcardsSubdivisionConfig(adapter);
  if(!cfg || !row || !adapter) return true;
  const level1Values = normalizeSubdivisionSelection(query.subdivision1);
  const level2Values = normalizeSubdivisionSelection(query.subdivision2);
  const level3Values = normalizeSubdivisionSelection(query.subdivision3);
  if(cfg.level1 && level1Values.length && !level1Values.includes(getSubdivisionRowValue(row, adapter, cfg.level1.key))) return false;
  if(cfg.level2 && level2Values.length && !level2Values.includes(getSubdivisionRowValue(row, adapter, cfg.level2.key))) return false;
  if(cfg.level3 && level3Values.length && !level3Values.includes(getSubdivisionRowValue(row, adapter, cfg.level3.key))) return false;
  return true;
}

function clampQuizQuestionCount(raw, poolSize){
  const max = Math.max(1, Number(poolSize) || 0);
  const parsed = Math.max(1, Number(raw) || 1);
  return Math.min(parsed, max);
}

function clampQuizOptionsCount(raw){
  return Math.max(2, Math.min(Number(raw) || 4, 6));
}

function calculateQuizTimerSeconds({ quizType, questionCount, optionsCount, doubleConfirm = false } = {}){
  const count = Math.max(1, Number(questionCount) || 1);
  const options = clampQuizOptionsCount(optionsCount);
  const type = String(quizType || "multiple_choice");
  let total = 0;
  if(type === "typing"){
    total = (count * 13) + 20;
  } else if(type === "matching"){
    total = (count * 9) + 18;
  } else {
    total = (count * (5 + (options * 2))) + 12;
    if(doubleConfirm) total += count;
  }
  return Math.max(15, Math.round(total / 5) * 5);
}

function formatSecondsCompact(totalSeconds){
  const secs = Math.max(0, Number(totalSeconds) || 0);
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if(mins <= 0) return `${rem}s`;
  if(rem === 0) return `${mins}m`;
  return `${mins}m ${rem}s`;
}

function getFlashcardsFieldLabel(fieldKey, optionMap){
  const key = String(fieldKey || "").trim();
  if(!key) return "-";
  return optionMap.get(key) || localizeFlashcardsFieldLabel(key, formatHeaderLabel(key));
}

function setFlashcardsText(id, value){
  const el = document.getElementById(id);
  if(el) el.textContent = String(value ?? "");
}

function setFlashcardsOptionalText(id, value){
  const el = document.getElementById(id);
  if(!el) return;
  const text = String(value || "").trim();
  el.textContent = text;
  el.classList.toggle("hidden", !text);
}

function syncFlashcardsDashboard(options = null){
  const displayQuery = flashcardsV2State.session.deck.length && flashcardsV2State.session.querySnapshot
    ? flashcardsV2State.session.querySnapshot
    : flashcardsV2State.query;
  const optionList = Array.isArray(options) && displayQuery === flashcardsV2State.query
    ? options
    : getFieldOptionsForDomains(displayQuery.domains);
  const optionMap = new Map(optionList.map(opt => [opt.key, opt.label]));
  const selectedAdapter = flashcardsV2State.adapterByKey.get(displayQuery.domains[0] || "");
  const selectedDomainLabel = displayQuery.domains.length > 1 ? tOr('study_all_domains', 'All available domains') : selectedAdapter ? localizeDatasetLabel(selectedAdapter.key, selectedAdapter.label) : "-";
  const frontLabel = getFlashcardsFieldLabel(displayQuery.frontFieldKey, optionMap);
  const backLabel = getFlashcardsFieldLabel(displayQuery.backFieldKey, optionMap);
  const frontSecondaryLabel = displayQuery.frontFieldSecondaryKey
    ? getFlashcardsFieldLabel(displayQuery.frontFieldSecondaryKey, optionMap)
    : "";
  const backSecondaryLabel = displayQuery.backFieldSecondaryKey
    ? getFlashcardsFieldLabel(displayQuery.backFieldSecondaryKey, optionMap)
    : "";
  setFlashcardsText("flashcards-loaded-terms", flashcardsV2State.allTerms.length);
  setFlashcardsText("flashcards-selected-domain", selectedDomainLabel);
  setFlashcardsText("flashcards-front-field-pill", frontLabel);
  setFlashcardsText("flashcards-back-field-pill", backLabel);
  setFlashcardsText("flashcards-front-primary-label", frontLabel);
  setFlashcardsText("flashcards-back-primary-label", backLabel);
  setFlashcardsOptionalText("flashcards-front-secondary-label", frontSecondaryLabel);
  setFlashcardsOptionalText("flashcards-back-secondary-label", backSecondaryLabel);
}

function refreshFlashcardsBuilderUI(msgText = ""){
  const subdivisionWrap = document.getElementById("flashcards-subdivision-wrap");
  const subdivision1Label = document.getElementById("flashcards-subdivision1-label");
  const subdivision1Sel = document.getElementById("flashcards-subdivision1");
  const subdivision2Wrap = document.getElementById("flashcards-subdivision2-wrap");
  const subdivision2Label = document.getElementById("flashcards-subdivision2-label");
  const subdivision2Sel = document.getElementById("flashcards-subdivision2");
  const subdivision3Wrap = document.getElementById("flashcards-subdivision3-wrap");
  const subdivision3Label = document.getElementById("flashcards-subdivision3-label");
  const subdivision3Sel = document.getElementById("flashcards-subdivision3");
  const frontSel = document.getElementById("flashcards-front-field");
  const frontSel2 = document.getElementById("flashcards-front-field-2");
  const backSel = document.getElementById("flashcards-back-field");
  const backSel2 = document.getElementById("flashcards-back-field-2");
  const onlySel = document.getElementById("flashcards-only");
  const limitSel = document.getElementById("flashcards-limit");
  const msg = document.getElementById("flashcards-builder-msg");
  if(!subdivisionWrap || !subdivision1Label || !subdivision1Sel || !subdivision2Wrap || !subdivision2Label || !subdivision2Sel || !subdivision3Wrap || !subdivision3Label || !subdivision3Sel || !frontSel || !frontSel2 || !backSel || !backSel2 || !onlySel || !limitSel || !msg) return;

  const selectedDomains = getSelectedFlashcardsDomains();
  if(selectedDomains.length) flashcardsV2State.query.domains = selectedDomains;
  else if(!flashcardsV2State.query.domains.length && getVisibleStudyAdapters().length) flashcardsV2State.query.domains = [getVisibleStudyAdapters()[0].key];
  renderFlashcardsDomains();

  const domainKey = flashcardsV2State.query.domains[0] || "";
  const adapter = flashcardsV2State.adapterByKey.get(domainKey) || null;
  const cfg = getFlashcardsSubdivisionConfig(adapter);
  subdivisionWrap.classList.toggle('is-progressive', !!cfg?.progressive);
  const domainRows = flashcardsV2State.allTerms.filter(row => row && row._domain === domainKey);
  const hideLevel = (wrap, container)=>{ wrap.classList.add('hidden'); if(container) container.innerHTML=''; };

  if(!cfg){
    subdivisionWrap.classList.add("hidden"); hideLevel(subdivision2Wrap, subdivision2Sel); hideLevel(subdivision3Wrap, subdivision3Sel);
    flashcardsV2State.query.subdivision1 = []; flashcardsV2State.query.subdivision2 = []; flashcardsV2State.query.subdivision3 = [];
    subdivision1Sel.innerHTML = "";
  } else {
    subdivisionWrap.classList.remove("hidden");
    subdivision1Label.textContent = cfg.level1?.label || tOr("quiz_subdivision", "Subdivision");
    const level1Options = cfg.level1 ? getSubdivisionOptions(adapter, cfg.level1.key, domainRows) : [];
    const selected1 = normalizeSubdivisionSelection(flashcardsV2State.query.subdivision1).filter(value => level1Options.includes(value));
    flashcardsV2State.query.subdivision1 = selected1;
    const render1 = cfg.progressive ? renderProgressiveStudyChoices : renderSubdivisionChecklist;
    render1(subdivision1Sel, level1Options, selected1, nextValues => {
      flashcardsV2State.query.subdivision1 = nextValues;
      refreshFlashcardsBuilderUI();
    });

    if(cfg.level2 && (!cfg.progressive || subdivisionHasSelection(flashcardsV2State.query.subdivision1))){
      subdivision2Wrap.classList.remove("hidden"); subdivision2Label.textContent = cfg.level2.label;
      const rows2 = subdivisionHasSelection(flashcardsV2State.query.subdivision1)
        ? domainRows.filter(row => normalizeSubdivisionSelection(flashcardsV2State.query.subdivision1).includes(getSubdivisionRowValue(row, adapter, cfg.level1.key)))
        : domainRows;
      const options2 = getSubdivisionOptions(adapter, cfg.level2.key, rows2);
      const selected2 = normalizeSubdivisionSelection(flashcardsV2State.query.subdivision2).filter(value => options2.includes(value));
      flashcardsV2State.query.subdivision2 = selected2;
      if(cfg.progressive){
        const groups2 = getProgressiveSubdivisionGroups(rows2, adapter, cfg.level1.key, cfg.level2.key, flashcardsV2State.query.subdivision1);
        renderProgressiveStudyGroups(subdivision2Sel, groups2, selected2, nextValues => {
          flashcardsV2State.query.subdivision2 = nextValues;
          refreshFlashcardsBuilderUI();
        });
      } else {
        renderSubdivisionChecklist(subdivision2Sel, options2, selected2, nextValues => {
          flashcardsV2State.query.subdivision2 = nextValues;
          refreshFlashcardsBuilderUI();
        });
      }
    } else { flashcardsV2State.query.subdivision2 = []; hideLevel(subdivision2Wrap, subdivision2Sel); }

    if(cfg.level3 && subdivisionHasSelection(flashcardsV2State.query.subdivision2)){
      subdivision3Wrap.classList.remove("hidden"); subdivision3Label.textContent = cfg.level3.label;
      const rows3 = domainRows.filter(row =>
        (!subdivisionHasSelection(flashcardsV2State.query.subdivision1) || normalizeSubdivisionSelection(flashcardsV2State.query.subdivision1).includes(getSubdivisionRowValue(row, adapter, cfg.level1.key))) &&
        (!subdivisionHasSelection(flashcardsV2State.query.subdivision2) || normalizeSubdivisionSelection(flashcardsV2State.query.subdivision2).includes(getSubdivisionRowValue(row, adapter, cfg.level2.key)))
      );
      const options3 = getSubdivisionOptions(adapter, cfg.level3.key, rows3);
      const selected3 = normalizeSubdivisionSelection(flashcardsV2State.query.subdivision3).filter(value => options3.includes(value));
      flashcardsV2State.query.subdivision3 = selected3;
      renderProgressiveStudyChoices(subdivision3Sel, options3, selected3, nextValues => {
        flashcardsV2State.query.subdivision3 = nextValues; refreshFlashcardsBuilderUI();
      });
    } else { flashcardsV2State.query.subdivision3 = []; hideLevel(subdivision3Wrap, subdivision3Sel); }
  }

  const options = getFieldOptionsForDomains(flashcardsV2State.query.domains);
  frontSel.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  frontSel2.innerHTML = [`<option value="">${escapeHTML(tOr("flashcards_none", "None"))}</option>`, ...options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`)].join("");
  backSel.innerHTML = options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`).join("");
  backSel2.innerHTML = [`<option value="">${escapeHTML(tOr("flashcards_none", "None"))}</option>`, ...options.map(opt => `<option value="${escapeHTML(opt.key)}">${escapeHTML(opt.label)}</option>`)].join("");
  const keys = options.map(opt => opt.key);
  const preferred = getPreferredStudyFields(keys, flashcardsV2State.query.domains.length > 1 ? "all" : flashcardsV2State.query.domains[0]);
  if(!keys.includes(flashcardsV2State.query.frontFieldKey)) flashcardsV2State.query.frontFieldKey = preferred.front;
  if(!keys.includes(flashcardsV2State.query.backFieldKey) || flashcardsV2State.query.backFieldKey === flashcardsV2State.query.frontFieldKey){
    flashcardsV2State.query.backFieldKey = preferred.back !== flashcardsV2State.query.frontFieldKey ? preferred.back : keys.find(key => key !== flashcardsV2State.query.frontFieldKey) || "";
  }
  if(flashcardsV2State.query.frontFieldKey) frontSel.value = flashcardsV2State.query.frontFieldKey;
  if(keys.includes(flashcardsV2State.query.frontFieldSecondaryKey)) frontSel2.value = flashcardsV2State.query.frontFieldSecondaryKey; else frontSel2.value = "";
  if(flashcardsV2State.query.backFieldKey) backSel.value = flashcardsV2State.query.backFieldKey;
  if(keys.includes(flashcardsV2State.query.backFieldSecondaryKey)) backSel2.value = flashcardsV2State.query.backFieldSecondaryKey; else backSel2.value = "";
  onlySel.value = flashcardsV2State.query.only;
  limitSel.value = String(flashcardsV2State.query.limit || 20);
  document.querySelectorAll('[data-flash-review-mode]').forEach(button => {
    const active = String(button.getAttribute('data-flash-review-mode') || '') === String(flashcardsV2State.query.reviewMode || 'smart');
    button.classList.toggle('is-active', active); button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  const selectedAdapter = flashcardsV2State.adapterByKey.get(flashcardsV2State.query.domains[0] || "");
  const selectedDomainLabel = flashcardsV2State.query.domains.length > 1 ? tOr('study_all_domains', 'All available domains') : selectedAdapter ? localizeDatasetLabel(selectedAdapter.key, selectedAdapter.label) : "-";
  const base = `${tOr("flashcards_loaded_terms", "Loaded terms")}: ${flashcardsV2State.allTerms.length} | ${tOr("flashcards_selected_domain", "Selected domain")}: ${selectedDomainLabel}`;
  syncFlashcardsDashboard(options);
  msg.textContent = msgText ? `${msgText} | ${base}` : base;
}

function renderFlashcardsPlayer(){
  const cardBtn = document.getElementById("flashcards-card");
  const frontEl = document.getElementById("flashcards-front");
  const frontSubEl = document.getElementById("flashcards-front-secondary");
  const backEl = document.getElementById("flashcards-back-side");
  const backSubEl = document.getElementById("flashcards-back-secondary");
  const ratings = document.getElementById("flashcards-ratings");
  const progressEl = document.getElementById("flashcards-progress");
  const revealBtn = document.getElementById("flashcards-reveal");
  const againBtn = document.getElementById("flashcards-again");
  const goodBtn = document.getElementById("flashcards-good");
  const hardBtn = document.getElementById("flashcards-hard");
  const easyBtn = document.getElementById("flashcards-easy");
  const generatedCountEl = document.getElementById("flashcards-generated-count");
  const progressBarEl = document.getElementById("flashcards-progress-bar");
  const masteryEl = document.getElementById("flashcards-mastery");
  const difficultBtn = document.getElementById("flashcards-toggle-difficult");
  if(!cardBtn || !frontEl || !frontSubEl || !backEl || !backSubEl || !ratings || !progressEl || !revealBtn || !againBtn || !goodBtn || !easyBtn) return;

  const deck = flashcardsV2State.session.deck;
  const index = flashcardsV2State.session.index;
  const current = deck[index] || null;
  const currentProgress = current ? ((loadProgress(getUserStorageKey()) || {})[current.termId] || {}) : {};
  const masteryState = current ? getMasteryState(currentProgress) : 'new';
  const masteryLabelKey = `study_mastery_${masteryState}`;
  const masteryFallback = ({ new: 'New', learning: 'Learning', familiar: 'Familiar', mastered: 'Mastered', difficult: 'Difficult' })[masteryState] || 'New';
  const progressText = current ? `${Math.min(index + 1, deck.length)}/${deck.length}` : flashcardsV2State.session.completed ? `${flashcardsV2State.session.completedCount}/${flashcardsV2State.session.completedCount}` : `0/${deck.length}`;
  if(masteryEl){
    masteryEl.dataset.state = masteryState;
    masteryEl.textContent = tOr(masteryLabelKey, masteryFallback);
  }
  if(difficultBtn){
    const manuallyMarked = !!currentProgress.manualDifficult;
    difficultBtn.disabled = !current;
    difficultBtn.classList.toggle('is-active', manuallyMarked);
    difficultBtn.textContent = manuallyMarked ? tOr('study_unmark_difficult', 'Unmark difficult') : tOr('study_mark_difficult', 'Mark difficult');
  }
  syncFlashcardsDashboard();
  if(generatedCountEl) generatedCountEl.textContent = String(flashcardsV2State.session.initialCount);
  if(progressBarEl) progressBarEl.style.width = flashcardsV2State.session.completed ? "100%" : deck.length ? `${(Math.min(index + 1, deck.length) / deck.length) * 100}%` : "0%";
  cardBtn.classList.toggle("is-empty", !current);
  cardBtn.setAttribute("aria-disabled", current ? "false" : "true");
  if(!current){
    frontEl.textContent = flashcardsV2State.session.completed ? tOr('study_session_complete', 'Session complete. Open the builder to choose another deck.') : tOr("flashcards_no_active_session", "No active session. Generate a deck first.");
    frontSubEl.textContent = "";
    backEl.textContent = "";
    backSubEl.textContent = "";
    cardBtn.classList.remove("is-flipped");
    ratings.classList.add("hidden");
    progressEl.textContent = progressText;
    revealBtn.disabled = true;
    revealBtn.classList.remove("hidden");
    againBtn.disabled = true;
    if(hardBtn) hardBtn.disabled = true;
    goodBtn.disabled = true;
    easyBtn.disabled = true;
    return;
  }
  frontEl.textContent = current.front;
  frontSubEl.textContent = String(current.frontSecondary || "");
  backEl.textContent = current.back;
  backSubEl.textContent = String(current.backSecondary || "");
  const showingBack = !!flashcardsV2State.session.revealed;
  cardBtn.classList.toggle("is-flipped", showingBack);
  cardBtn.setAttribute('aria-label', showingBack ? tOr('study_show_front', 'Show front') : tOr('study_show_answer', 'Show answer'));
  ratings.classList.toggle("hidden", !showingBack);
  progressEl.textContent = progressText;
  revealBtn.disabled = false;
  revealBtn.classList.remove("hidden");
  revealBtn.textContent = showingBack ? tOr('study_show_front', 'Show front') : tOr('study_show_answer', 'Show answer');
  const canRate = showingBack;
  againBtn.disabled = !canRate;
  goodBtn.disabled = !canRate;
  if(hardBtn) hardBtn.disabled = !canRate;
  easyBtn.disabled = !canRate;
}

function applyFlashcardsRating(termId, rating){
  const userKey = getUserStorageKey();
  const progress = loadProgress(userKey) || {};
  progress[termId] = recordStudyEvent(progress[termId], rating);
  saveProgress(userKey, progress);
  renderStudyOverview();
}

function toggleCurrentFlashcardDifficult(){
  const current = flashcardsV2State.session.deck[flashcardsV2State.session.index] || null;
  if(!current) return;
  const userKey = getUserStorageKey();
  const progress = loadProgress(userKey) || {};
  const previous = progress[current.termId] || {};
  progress[current.termId] = setManualDifficult(previous, !previous.manualDifficult);
  saveProgress(userKey, progress);
  renderStudyOverview();
  renderFlashcardsPlayer();
}

function startFlashcardsSession(deck){
  flashcardsV2State.session.deck = Array.isArray(deck) ? deck : [];
  flashcardsV2State.session.initialCount = flashcardsV2State.session.deck.length;
  flashcardsV2State.session.completedCount = 0;
  flashcardsV2State.session.index = 0;
  flashcardsV2State.session.revealed = false;
  flashcardsV2State.session.completed = false;
  flashcardsV2State.session.querySnapshot = flashcardsV2State.session.deck.length
    ? {
        ...flashcardsV2State.query,
        subdivision1: normalizeSubdivisionSelection(flashcardsV2State.query.subdivision1),
        subdivision2: normalizeSubdivisionSelection(flashcardsV2State.query.subdivision2),
        subdivision3: normalizeSubdivisionSelection(flashcardsV2State.query.subdivision3)
      }
    : null;
  renderFlashcardsPlayer();
}

function setFlashcardsBuilderCollapsed(collapsed){
  const builderCard = document.getElementById("flashcards-builder-card");
  const toggleBtn = document.getElementById("flashcards-builder-toggle");
  const resume = document.getElementById("flashcards-resume");
  const screen = document.getElementById("screen-flashcards");
  if(builderCard) builderCard.classList.toggle("hidden", !!collapsed);
  if(screen) screen.classList.toggle("flashcards-builder-collapsed", !!collapsed);
  if(toggleBtn){
    toggleBtn.classList.toggle("hidden", !collapsed);
    toggleBtn.textContent = collapsed ? `← ${tOr('study_flashcard_setup', 'Flashcard setup')}` : tOr('flashcards_builder_hide', 'Hide setup');
  }
  if(resume) resume.classList.toggle("hidden", !!collapsed || !flashcardsV2State.session.deck.length);
}

function generateFlashcardsSession(){
  const msg = document.getElementById("flashcards-builder-msg");
  const subdivision1Sel = document.getElementById("flashcards-subdivision1");
  const subdivision2Sel = document.getElementById("flashcards-subdivision2");
  const subdivision3Sel = document.getElementById("flashcards-subdivision3");
  const frontSel = document.getElementById("flashcards-front-field");
  const frontSel2 = document.getElementById("flashcards-front-field-2");
  const backSel = document.getElementById("flashcards-back-field");
  const backSel2 = document.getElementById("flashcards-back-field-2");
  const onlySel = document.getElementById("flashcards-only");
  const limitSel = document.getElementById("flashcards-limit");
  if(!msg || !subdivision1Sel || !subdivision2Sel || !subdivision3Sel || !frontSel || !frontSel2 || !backSel || !backSel2 || !onlySel || !limitSel) return;

  const selected = getSelectedFlashcardsDomains();
  flashcardsV2State.query.domains = selected;
  flashcardsV2State.query.subdivision1 = getChecklistSelectedValues(subdivision1Sel);
  flashcardsV2State.query.subdivision2 = getChecklistSelectedValues(subdivision2Sel);
  flashcardsV2State.query.subdivision3 = getChecklistSelectedValues(subdivision3Sel);
  flashcardsV2State.query.frontFieldKey = String(frontSel.value || "");
  flashcardsV2State.query.frontFieldSecondaryKey = String(frontSel2.value || "");
  flashcardsV2State.query.backFieldKey = String(backSel.value || "");
  flashcardsV2State.query.backFieldSecondaryKey = String(backSel2.value || "");
  flashcardsV2State.query.only = String(onlySel.value || "random");
  flashcardsV2State.query.limit = String(limitSel.value || "20") === "all" ? "all" : Math.max(1, Number(limitSel.value) || 20);

  if(!flashcardsV2State.query.domains.length){
    msg.textContent = tOr("flashcards_select_one_domain", "Select at least one domain.");
    startFlashcardsSession([]);
    return;
  }
  if(!flashcardsV2State.query.frontFieldKey || !flashcardsV2State.query.backFieldKey){
    msg.textContent = tOr("flashcards_select_front_back", "Select front and back fields.");
    startFlashcardsSession([]);
    return;
  }
  if(flashcardsV2State.query.frontFieldKey === flashcardsV2State.query.backFieldKey){
    msg.textContent = tOr("flashcards_front_back_same", "Front and Back cannot be the same field.");
    startFlashcardsSession([]);
    return;
  }

  const progress = loadProgress(getUserStorageKey()) || {};
  const deck = buildDeck({
    query: { ...flashcardsV2State.query, savedIds: getSavedStudyIds() },
    terms: flashcardsV2State.allTerms,
    progress,
    adapters: flashcardsV2State.adapters
  });
  msg.textContent = `${tOr("flashcards_generated_cards", "Generated")} ${deck.length} ${tOr("flashcards_cards_suffix", "card(s).")}`;
  if(!deck.length) msg.textContent = flashcardsV2State.query.reviewMode === "due" || flashcardsV2State.query.only === "due" ? tOr('study_no_due', 'No cards due now. Switch to Smart or Random review to keep studying.')
    : flashcardsV2State.query.only === "saved" ? tOr('study_no_saved_cards', 'No saved terms have both selected fields. Save a term or change the direction.')
    : flashcardsV2State.query.only === "wrong" ? tOr('study_no_wrong_cards', 'No quiz mistakes for these fields yet.')
    : flashcardsV2State.query.only === "recent" ? tOr('study_no_recent_cards', 'No recently added cards have both selected fields.')
    : tOr('study_no_cards', 'No cards have both selected fields in this source. Try another domain or direction.');
  startFlashcardsSession(deck);
  if(deck.length > 0) setFlashcardsBuilderCollapsed(true);
}

function handleFlashcardsRating(rating){
  const deck = flashcardsV2State.session.deck;
  const index = flashcardsV2State.session.index;
  const current = deck[index] || null;
  if(!current || !flashcardsV2State.session.revealed) return;
  applyFlashcardsRating(current.termId, rating);
  if(rating === "again" && Number(current.retryCount || 0) < 2){
    deck.splice(Math.min(index + 3, deck.length), 0, { ...current, retryCount: Number(current.retryCount || 0) + 1 });
  }
  flashcardsV2State.session.index += 1;
  flashcardsV2State.session.revealed = false;
  if(flashcardsV2State.session.index >= deck.length){
    const msg = document.getElementById("flashcards-builder-msg");
    if(msg) msg.textContent = `${tOr("flashcards_session_finished", "Session finished.")} ${tOr("flashcards_reviewed", "Reviewed")} ${deck.length} ${tOr("flashcards_cards_suffix", "card(s).")}`;
    flashcardsV2State.session.completedCount = deck.length;
    flashcardsV2State.session.deck = [];
    flashcardsV2State.session.index = 0;
    flashcardsV2State.session.completed = true;
    flashcardsV2State.session.querySnapshot = null;
    const resume = document.getElementById("flashcards-resume");
    if(resume) resume.classList.add("hidden");
    saveUserProfileNow("flashcards_session_end");
  }
  renderFlashcardsPlayer();
  requestAnimationFrame(()=>{
    const next = flashcardsV2State.session.deck[flashcardsV2State.session.index]
      ? document.getElementById('flashcards-reveal')
      : document.getElementById('flashcards-builder-toggle');
    next?.focus({ preventScroll: true });
  });
}

function toggleCurrentFlashcardFace(forceBack = null){
  if(!flashcardsV2State.session.deck[flashcardsV2State.session.index]) return;
  const currentlyBack = !!flashcardsV2State.session.revealed;
  flashcardsV2State.session.revealed = typeof forceBack === 'boolean' ? forceBack : !currentlyBack;
  renderFlashcardsPlayer();
  requestAnimationFrame(()=>{
    const target = flashcardsV2State.session.revealed
      ? document.getElementById('flashcards-again')
      : document.getElementById('flashcards-reveal');
    target?.focus({ preventScroll: true });
  });
}

function revealCurrentFlashcard(){
  toggleCurrentFlashcardFace(true);
}

function initFlashcardsV2(){
  const domainsWrap = document.getElementById("flashcards-domains");
  const subdivision1Sel = document.getElementById("flashcards-subdivision1");
  const subdivision2Sel = document.getElementById("flashcards-subdivision2");
  const frontSel = document.getElementById("flashcards-front-field");
  const frontSel2 = document.getElementById("flashcards-front-field-2");
  const backSel = document.getElementById("flashcards-back-field");
  const backSel2 = document.getElementById("flashcards-back-field-2");
  const onlySel = document.getElementById("flashcards-only");
  const limitSel = document.getElementById("flashcards-limit");
  const generateBtn = document.getElementById("flashcards-generate");
  const cardBtn = document.getElementById("flashcards-card");
  const revealBtn = document.getElementById("flashcards-reveal");
  const againBtn = document.getElementById("flashcards-again");
  const goodBtn = document.getElementById("flashcards-good");
  const hardBtn = document.getElementById("flashcards-hard");
  const easyBtn = document.getElementById("flashcards-easy");
  const swapBtn = document.getElementById("flashcards-swap-direction");
  const difficultBtn = document.getElementById("flashcards-toggle-difficult");
  if(!domainsWrap || !subdivision1Sel || !subdivision2Sel || !frontSel || !frontSel2 || !backSel || !backSel2 || !onlySel || !limitSel || !generateBtn || !cardBtn || !revealBtn || !againBtn || !goodBtn || !easyBtn) return;

  ensureFlashcardsV2DataLoaded().then(()=>{
    refreshFlashcardsBuilderUI();
    renderFlashcardsPlayer();
  });

  domainsWrap.addEventListener("change", ()=>{
    flashcardsV2State.query.subdivision1 = [];
    flashcardsV2State.query.subdivision2 = [];
    flashcardsV2State.query.subdivision3 = [];
    flashcardsV2State.query.frontFieldKey = "";
    flashcardsV2State.query.backFieldKey = "";
    flashcardsV2State.query.frontFieldSecondaryKey = "";
    flashcardsV2State.query.backFieldSecondaryKey = "";
    refreshFlashcardsBuilderUI();
  });
  frontSel.addEventListener("change", ()=>{
    flashcardsV2State.query.frontFieldKey = String(frontSel.value || "");
    if(frontSel2.value === frontSel.value){ frontSel2.value = ""; flashcardsV2State.query.frontFieldSecondaryKey = ""; }
    if(flashcardsV2State.query.frontFieldKey === String(backSel.value || "")){
      const alt = [...backSel.options].map(opt => opt.value).find(v => v !== flashcardsV2State.query.frontFieldKey);
      if(alt) backSel.value = alt;
    }
    flashcardsV2State.query.backFieldKey = String(backSel.value || "");
    syncFlashcardsDashboard();
  });
  frontSel2.addEventListener("change", ()=>{
    const val = String(frontSel2.value || "");
    flashcardsV2State.query.frontFieldSecondaryKey = val && val !== String(frontSel.value || "") ? val : "";
    if(flashcardsV2State.query.frontFieldSecondaryKey !== val) frontSel2.value = "";
    syncFlashcardsDashboard();
  });
  backSel.addEventListener("change", ()=>{
    flashcardsV2State.query.backFieldKey = String(backSel.value || "");
    if(backSel2.value === backSel.value){ backSel2.value = ""; flashcardsV2State.query.backFieldSecondaryKey = ""; }
    if(flashcardsV2State.query.backFieldKey === String(frontSel.value || "")){
      const alt = [...frontSel.options].map(opt => opt.value).find(v => v !== flashcardsV2State.query.backFieldKey);
      if(alt) frontSel.value = alt;
    }
    flashcardsV2State.query.frontFieldKey = String(frontSel.value || "");
    syncFlashcardsDashboard();
  });
  backSel2.addEventListener("change", ()=>{
    const val = String(backSel2.value || "");
    flashcardsV2State.query.backFieldSecondaryKey = val && val !== String(backSel.value || "") ? val : "";
    if(flashcardsV2State.query.backFieldSecondaryKey !== val) backSel2.value = "";
    syncFlashcardsDashboard();
  });
  onlySel.addEventListener("change", ()=>{
    flashcardsV2State.query.only = String(onlySel.value || "random");
    syncFlashcardsDashboard();
  });
  limitSel.addEventListener("change", ()=>{
    flashcardsV2State.query.limit = String(limitSel.value || "20") === "all" ? "all" : Math.max(1, Number(limitSel.value) || 20);
    syncFlashcardsDashboard();
  });
  document.querySelectorAll('[data-flash-review-mode]').forEach(button => button.addEventListener('click', ()=>{
    flashcardsV2State.query.reviewMode = String(button.getAttribute('data-flash-review-mode') || 'smart');
    refreshFlashcardsBuilderUI();
  }));
  swapBtn?.addEventListener('click', ()=>{
    const front = String(frontSel.value || '');
    const back = String(backSel.value || '');
    if(!front || !back || front === back) return;
    frontSel.value = back;
    backSel.value = front;
    flashcardsV2State.query.frontFieldKey = back;
    flashcardsV2State.query.backFieldKey = front;
    const frontExtra = String(frontSel2.value || '');
    const backExtra = String(backSel2.value || '');
    frontSel2.value = backExtra;
    backSel2.value = frontExtra;
    flashcardsV2State.query.frontFieldSecondaryKey = backExtra;
    flashcardsV2State.query.backFieldSecondaryKey = frontExtra;
    syncFlashcardsDashboard();
  });
  difficultBtn?.addEventListener('click', toggleCurrentFlashcardDifficult);
  generateBtn.addEventListener("click", ()=> generateFlashcardsSession());
  cardBtn.addEventListener("click", ()=> toggleCurrentFlashcardFace());
  revealBtn.addEventListener("click", ()=> toggleCurrentFlashcardFace());
  againBtn.addEventListener("click", ()=> handleFlashcardsRating("again"));
  goodBtn.addEventListener("click", ()=> handleFlashcardsRating("good"));
  hardBtn?.addEventListener("click", ()=> handleFlashcardsRating("hard"));
  easyBtn.addEventListener("click", ()=> handleFlashcardsRating("easy"));
}

function handleFlashcardsKeyboardShortcuts(event){
  const screen = document.getElementById('screen-flashcards');
  if(!screen || screen.classList.contains('hidden') || event.repeat) return;
  if(event.target instanceof Element && event.target.closest('input, select, textarea, [contenteditable="true"]')) return;
  const current = flashcardsV2State.session.deck[flashcardsV2State.session.index];
  if(event.key === 'Escape' && screen.classList.contains('flashcards-builder-collapsed')){
    event.preventDefault();
    setFlashcardsBuilderCollapsed(false);
    return;
  }
  if(!current) return;
  if(event.code === 'Space' && !(event.target instanceof Element && event.target.closest('button'))){
    event.preventDefault();
    toggleCurrentFlashcardFace();
  }
  const rating = { '1': 'again', '2': 'hard', '3': 'good', '4': 'easy' }[event.key];
  if(rating && flashcardsV2State.session.revealed){
    event.preventDefault();
    handleFlashcardsRating(rating);
  }
}

function isSmokeMode(){
  return new URLSearchParams(window.location.search).get("smoke") === "1";
}

function waitForNextUiTurn(){
  return new Promise((resolve)=>{
    requestAnimationFrame(()=> setTimeout(resolve, 0));
  });
}

function exposeSmokeTestApi(){
  if(!isSmokeMode()) return;
  window.__appTestApi = {
    ready(){
      return appReadyPromise || Promise.resolve();
    },
    isGuestMode(){
      return !state.currentUser && !isProfileSessionActive();
    },
    async saveSmokeTerm(token){
      const marker = String(token || `smoke-${Date.now()}`);
      showScreen('screen-entry', { skipNavStack: true });
      const categorySelect = document.getElementById('entry-category');
      if(categorySelect) categorySelect.value = 'anatomy';
      await renderEntryCategoryFields();
      const firstField = document.querySelector('#entry-dynamic-fields input:not([type="file"]), #entry-dynamic-fields textarea');
      if(!firstField) return false;
      firstField.value = `SMOKE ${marker}`;
      const saveBtn = document.getElementById('save-term');
      if(saveBtn) saveBtn.click();
      await waitForNextUiTurn();
      return getLocalTerms().some(term => JSON.stringify(term || {}).includes(marker));
    },
    hasSmokeTerm(token){
      const marker = String(token || "");
      return getLocalTerms().some(term => JSON.stringify(term || {}).includes(marker));
    },
    cleanupSmokeTerm(token){
      const marker = String(token || "");
      if(!marker) return false;
      const filtered = getLocalTerms().filter(term => !JSON.stringify(term || {}).includes(marker));
      setLocalTerms(filtered);
      renderEntryHistory();
      return true;
    },
    async searchSmoke(query){
      showScreen('screen-search', { skipNavStack: true });
      const dataset = document.getElementById('search-dataset');
      const input = document.getElementById('search-input');
      if(dataset) dataset.value = 'all';
      if(input) input.value = String(query || "");
      await runMainSearchNow();
      return document.querySelectorAll('#search-results .result').length;
    },
    async startQuizSmoke(){
      showScreen('screen-quiz', { skipNavStack: true });
      await ensureFlashcardsV2DataLoaded();
      renderQuizGeneratorUi();
      renderQuizStudioInsights();
      const questionCount = document.getElementById('quiz-question-count');
      const startBtn = document.getElementById('start-quiz');
      if(questionCount) questionCount.value = '5';
      if(startBtn) startBtn.click();
      await waitForNextUiTurn();
      const quizArea = document.getElementById('quiz-area');
      const stage = document.getElementById('quiz-session-stage');
      return !!quizArea && !!stage && !stage.classList.contains('hidden') && String(quizArea.textContent || '').trim().length > 0;
    },
    async generateFlashcardsSmoke(){
      showScreen('screen-flashcards', { skipNavStack: true });
      await ensureFlashcardsV2DataLoaded();
      refreshFlashcardsBuilderUI();
      generateFlashcardsSession();
      await waitForNextUiTurn();
      return Array.isArray(flashcardsV2State.session.deck) ? flashcardsV2State.session.deck.length : 0;
    }
  };
}

window.addEventListener('popstate', ()=>{
  const screenId = getScreenForRoute(getRouteFromLocation() || "menu");
  showScreen(screenId, { updateHistory: false, skipNavStack: true });
  void prepareScreenAfterNavigation(screenId);
});

function bootstrapApp(){
  if(appReadyPromise) return appReadyPromise;
  appReadyPromise = init();
  exposeSmokeTestApi();
  return appReadyPromise;
}

if(document.readyState === 'loading'){
  window.addEventListener('DOMContentLoaded', ()=>{ void bootstrapApp(); }, { once: true });
} else {
  void bootstrapApp();
}
