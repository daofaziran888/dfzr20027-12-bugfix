/**
 * 现场观察本：草稿、定位归属与本机日志的核心逻辑。
 *
 * 定位是异步的：请求发出到结果返回之间，点位可能已经被改掉、
 * 观察可能已经保存、页面也可能被系统回收。因此每次定位请求都
 * 绑定当初的点位（草稿 id + 点位名称）并持久化，结果返回时只按
 * 绑定关系投递：
 *
 *  - 当前草稿仍是当初的点位 → 写进草稿；
 *  - 当初的草稿已存成本机日志且点位一致 → 补进那条观察；
 *  - 点位对不上 → 存入「待补采」，由经办人核对后补办，
 *    绝不挂到别的点位的观察上。
 *
 * 同一次回调重复投递是幂等的：回执始终指向同一个目标；已撤回的
 * 坐标不会因为重复投递而重新挂上。
 */

const DRAFT_KEY = "field-notebook-draft";
const FIXES_KEY = "field-notebook-fixes-v1";

function readJson(storage, key, fallback) {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * @param {object} deps
 * @param {{ getItem(key: string): string | null, setItem(key: string, value: string): void }} deps.storage
 *   持久化草稿与定位台账的键值存储（浏览器里是 localStorage）。
 * @param {{ get(id: string): Promise<object | null>, put(row: object): Promise<void>, all(): Promise<object[]> }} deps.observations
 *   本机日志（浏览器里是 IndexedDB）。
 * @param {() => string} deps.randomId
 * @param {() => string} deps.now  返回 ISO 时间串
 */
export function createFieldNotebook({ storage, observations, randomId, now }) {
  const saved = readJson(storage, DRAFT_KEY, null);
  let draft =
    saved && saved.id
      ? { site: "", note: "", point: null, pointMeta: null, ...saved }
      : { id: randomId(), site: "", note: "", point: null, pointMeta: null };
  // 定位台账：fixId -> 请求/回执记录。页面被系统回收后重开仍在。
  const fixes = readJson(storage, FIXES_KEY, {});

  function saveDraft() {
    storage.setItem(DRAFT_KEY, JSON.stringify(draft));
  }
  function saveFixes() {
    storage.setItem(FIXES_KEY, JSON.stringify(fixes));
  }
  // 一次定位的归属回执：为哪个点位请求的、何时请求、何时返回
  function metaOf(fix) {
    return {
      fixId: fix.fixId,
      site: fix.site,
      requestedAt: fix.requestedAt,
      deliveredAt: fix.deliveredAt,
    };
  }
  function receiptOf(fix, duplicate) {
    return {
      fixId: fix.fixId,
      status: fix.status,
      site: fix.site,
      target: fix.target,
      duplicate,
    };
  }
  function publicFix(fix) {
    return {
      fixId: fix.fixId,
      site: fix.site,
      point: fix.point,
      requestedAt: fix.requestedAt,
      deliveredAt: fix.deliveredAt,
      status: fix.status,
      target: fix.target,
    };
  }
  // 草稿里的坐标不再属于当前点位时摘下来，按当初点位转入待补采
  function detachForeignPoint() {
    if (!draft.point) return;
    const meta = draft.pointMeta;
    const fixId = meta && meta.fixId;
    const fix = fixId ? fixes[fixId] : null;
    if (fix && (fix.status === "attached" || fix.status === "reclaimed")) {
      fix.status = "orphaned";
      fix.target = { kind: "orphan", id: fix.fixId };
    } else if (!fix) {
      // 没有台账记录的旧草稿坐标：按摘掉前的点位补一条待补采，不丢
      const orphanId = randomId();
      fixes[orphanId] = {
        fixId: orphanId,
        draftId: draft.id,
        site: (meta && meta.site) || draft.site || null,
        requestedAt: (meta && meta.requestedAt) || null,
        deliveredAt: (meta && meta.deliveredAt) || now(),
        status: "orphaned",
        point: draft.point,
        target: { kind: "orphan", id: orphanId },
      };
    }
    saveFixes();
    draft.point = null;
    draft.pointMeta = null;
  }

  return {
    /** 当前草稿（拷贝） */
    getDraft() {
      return { ...draft };
    },
    /**
     * 更新草稿内容。点位被改掉时，草稿里不属于新点位的坐标会被
     * 摘下并转入待补采，不会跟着新点位一起保存。
     */
    updateDraft({ site, note } = {}) {
      let detached = false;
      if (site !== undefined && site !== draft.site) {
        const meta = draft.pointMeta;
        if (draft.point && (!meta || meta.site !== site)) {
          detachForeignPoint();
          detached = true;
        }
        draft.site = site;
      }
      if (note !== undefined) draft.note = note;
      saveDraft();
      return { draft: { ...draft }, detached };
    },
    /** 发起定位：绑定当前草稿与点位，返回 fixId 供回调投递 */
    requestLocation() {
      const fix = {
        fixId: randomId(),
        draftId: draft.id,
        site: draft.site,
        requestedAt: now(),
        deliveredAt: null,
        status: "pending",
        point: null,
        target: null,
      };
      fixes[fix.fixId] = fix;
      saveFixes();
      return { fixId: fix.fixId };
    },
    /**
     * 定位回调投递。无论返回多晚、页面是否被回收过，都只按请求时
     * 绑定的点位归属；重复投递返回同一张回执，不产生第二条记录。
     */
    async deliverLocation(fixId, point) {
      let fix = fixes[fixId];
      if (!fix) {
        // 台账里没有的回调：归属不明，绝不能写进当前草稿
        fix = {
          fixId,
          draftId: null,
          site: null,
          requestedAt: null,
          deliveredAt: null,
          status: "pending",
          point: null,
          target: null,
        };
        fixes[fixId] = fix;
      }
      if (fix.status !== "pending") return receiptOf(fix, true);
      fix.point = point;
      fix.deliveredAt = now();
      if (draft.id === fix.draftId && draft.site === fix.site) {
        draft.point = point;
        draft.pointMeta = metaOf(fix);
        fix.status = "attached";
        fix.target = { kind: "draft", id: draft.id };
        saveDraft();
      } else {
        const row = fix.draftId ? await observations.get(fix.draftId) : null;
        if (row && row.site === fix.site) {
          row.point = point;
          row.pointMeta = metaOf(fix);
          await observations.put(row);
          fix.status = "attached";
          fix.target = { kind: "observation", id: row.id };
        } else {
          fix.status = "orphaned";
          fix.target = { kind: "orphan", id: fix.fixId };
        }
      }
      saveFixes();
      return receiptOf(fix, false);
    },
    /** 定位失败（拒绝、超时）：结束这次请求 */
    failLocation(fixId, message) {
      const fix = fixes[fixId];
      if (fix && fix.status === "pending") {
        fix.status = "failed";
        fix.error = String(message || "定位失败");
        saveFixes();
      }
    },
    /** 把草稿保存为一条本机日志，并换发新草稿 */
    async submitDraft() {
      const row = {
        id: draft.id,
        site: draft.site,
        note: draft.note,
        point: draft.point,
        pointMeta: draft.pointMeta,
        created: now(),
      };
      await observations.put(row);
      draft = { id: randomId(), site: "", note: "", point: null, pointMeta: null };
      saveDraft();
      return row;
    },
    /** 待补采列表：返回时点位已对不上的定位，按返回时间倒序 */
    listReclaims() {
      return Object.values(fixes)
        .filter((fix) => fix.status === "orphaned")
        .sort((a, b) => String(b.deliveredAt).localeCompare(String(a.deliveredAt)))
        .map(publicFix);
    },
    /** 补办：把待补采的定位填回当前草稿，由经办人核对后随草稿保存 */
    reclaim(fixId) {
      const fix = fixes[fixId];
      if (!fix || fix.status !== "orphaned") return null;
      draft.site = fix.site || "";
      draft.point = fix.point;
      draft.pointMeta = metaOf(fix);
      fix.status = "reclaimed";
      fix.target = { kind: "draft", id: draft.id };
      saveDraft();
      saveFixes();
      return { ...draft };
    },
    /** 撤回一条观察的坐标：材料上不再出具该位置，重复投递也不会挂回 */
    async withdrawObservationPoint(id) {
      const row = await observations.get(id);
      if (!row || !row.point) return null;
      const meta = row.pointMeta || null;
      row.point = null;
      row.pointMeta = { ...(meta || {}), withdrawn: true, withdrawnAt: now() };
      await observations.put(row);
      if (meta && meta.fixId && fixes[meta.fixId]) {
        fixes[meta.fixId].status = "withdrawn";
        saveFixes();
      }
      return row;
    },
    /** 导出：观察日志与待补采/已补办的定位回执，便于核对每次定位的归属 */
    async exportRows() {
      return {
        version: 1,
        exportedAt: now(),
        observations: await observations.all(),
        reclaims: Object.values(fixes)
          .filter((fix) => fix.status === "orphaned" || fix.status === "reclaimed")
          .map(publicFix),
      };
    },
  };
}
