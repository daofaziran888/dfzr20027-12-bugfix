import { $, list, action, notify } from "./client.js";
import { createFieldNotebook } from "./notebook.js";
const database = new Promise((resolve, reject) => {
  const request = indexedDB.open("field-notebook-v1", 1);
  request.onupgradeneeded = () =>
    request.result.createObjectStore("observations", { keyPath: "id" });
  request.onsuccess = () => resolve(request.result);
  request.onerror = () => reject(request.error);
});
async function records() {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .getAll();
    request.onsuccess = () =>
      resolve(
        request.result.sort((a, b) => b.created.localeCompare(a.created)),
      );
    request.onerror = () => reject(request.error);
  });
}
async function getObservation(id) {
  const db = await database;
  return new Promise((resolve, reject) => {
    const request = db
      .transaction("observations")
      .objectStore("observations")
      .get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}
async function putObservation(row) {
  const db = await database;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("observations", "readwrite");
    tx.objectStore("observations").put(row);
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error || new Error("本机存储不可用"));
  });
}
const notebook = createFieldNotebook({
  storage: localStorage,
  observations: { get: getObservation, put: putObservation, all: records },
  randomId: () => crypto.randomUUID(),
  now: () => new Date().toISOString(),
});
function coordinates(point) {
  return point
    ? `${point.lat.toFixed(5)}, ${point.lon.toFixed(5)}（±${Math.round(point.accuracy)} 米）`
    : "尚未定位";
}
function rowPosition(row) {
  if (row.point) return coordinates(row.point);
  return row.pointMeta && row.pointMeta.withdrawn ? "坐标已撤回" : "尚未定位";
}
function showDraftPoint() {
  $("location").textContent = coordinates(notebook.getDraft().point);
}
function persistDraft() {
  try {
    const { detached } = notebook.updateDraft({
      site: $("site").value,
      note: $("note").value,
    });
    if (detached) notify("点位已改，原坐标已转入待补采，未跟随新点位");
  } catch {
    notify("草稿写入失败，请检查本机可用空间", true);
  }
  showDraftPoint();
  refreshReclaims();
}
const restored = notebook.getDraft();
$("site").value = restored.site;
$("note").value = restored.note;
showDraftPoint();
$("form").addEventListener("input", persistDraft);
window.addEventListener("pagehide", persistDraft);
action($("locate"), "click", async () => {
  if (!navigator.geolocation)
    throw new Error("此设备无法定位，可以手工填写点位");
  persistDraft();
  const { fixId } = notebook.requestLocation();
  let pos;
  try {
    pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        timeout: 10000,
        enableHighAccuracy: true,
      }),
    );
  } catch (err) {
    notebook.failLocation(fixId, err && err.message);
    throw err;
  }
  const receipt = await notebook.deliverLocation(fixId, {
    lat: pos.coords.latitude,
    lon: pos.coords.longitude,
    accuracy: pos.coords.accuracy,
  });
  showDraftPoint();
  refreshReclaims();
  await refresh();
  if (receipt.target && receipt.target.kind === "draft") {
    notify("定位已加入草稿");
  } else if (receipt.target && receipt.target.kind === "observation") {
    notify("定位已补进当初点位的日志");
  } else {
    notify("点位已经变化，这次定位未写入当前观察，已存入待补采");
  }
});
async function refresh() {
  list(
    await records(),
    (el, row) => {
      const title = document.createElement("strong"),
        text = document.createElement("p"),
        meta = document.createElement("small");
      title.textContent = row.site;
      text.textContent = row.note;
      meta.textContent = `${new Date(row.created).toLocaleString()} · ${rowPosition(row)}`;
      el.append(title, text, meta);
      if (row.point) {
        const undo = document.createElement("button");
        undo.type = "button";
        undo.className = "secondary";
        undo.textContent = "撤回坐标";
        action(undo, "click", async () => {
          await notebook.withdrawObservationPoint(row.id);
          await refresh();
          notify("已撤回这条观察的坐标");
        });
        el.append(undo);
      }
    },
    "本机尚无观察记录。",
  );
}
function refreshReclaims() {
  const items = notebook.listReclaims();
  $("reclaims").hidden = items.length === 0;
  const nodes = items.map((fix) => {
    const article = document.createElement("article");
    const title = document.createElement("strong");
    const meta = document.createElement("small");
    const redo = document.createElement("button");
    title.textContent = fix.site || "（点位未填写）";
    meta.textContent = `${new Date(fix.deliveredAt).toLocaleString()} 返回 · ${coordinates(fix.point)}`;
    redo.type = "button";
    redo.className = "secondary";
    redo.textContent = "补办到这个点位";
    action(redo, "click", async () => {
      const draft = notebook.reclaim(fix.fixId);
      if (!draft) throw new Error("这条定位已被补办");
      $("site").value = draft.site;
      showDraftPoint();
      refreshReclaims();
      notify("已找回这次定位，请核对点位、补充笔记后保存");
    });
    article.append(title, meta, redo);
    return article;
  });
  $("reclaim-items").replaceChildren(...nodes);
}
action($("form"), "submit", async () => {
  persistDraft();
  const draft = notebook.getDraft();
  if (!draft.site.trim() || !draft.note.trim())
    throw new Error("请填写点位和笔记");
  await notebook.submitDraft();
  $("form").reset();
  showDraftPoint();
  refreshReclaims();
  await refresh();
  notify("已保存在这台设备");
});
action($("export"), "click", async () => {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(await notebook.exportRows(), null, 2)], {
      type: "application/json",
    }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = "field-notebook.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
});
refresh().catch((e) => notify(e.message, true));
refreshReclaims();
if ("serviceWorker" in navigator)
  navigator.serviceWorker
    .register("./sw.js")
    .catch(() => notify("离线启动未就绪，请联网重开一次", true));
