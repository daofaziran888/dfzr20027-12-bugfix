/**
 * 移动巡查定位归属 — 关键业务逻辑测试
 * 模拟「北闸发起定位 → 改填南闸点位 → 旧定位晚到 / 页面被回收」的完整过程，
 * 直接测试 public/desk/notebook.js 的纯逻辑（与页面共用同一份实现）。
 */
import { describe, expect, it } from 'vitest'
import { createFieldNotebook } from '../public/desk/notebook.js'

const north = { lat: 23.10251, lon: 113.25618, accuracy: 8 }
const south = { lat: 23.07713, lon: 113.24205, accuracy: 6 }

/** 一台设备的本地数据：localStorage + IndexedDB 的内存替身；open() 模拟一次页面打开 */
function makeDevice() {
  const storageData = new Map<string, string>()
  const storage = {
    getItem: (key: string) => (storageData.has(key) ? storageData.get(key)! : null),
    setItem: (key: string, value: string) => void storageData.set(key, value),
    removeItem: (key: string) => void storageData.delete(key),
  }
  const rows = new Map<string, any>()
  const observations = {
    get: async (id: string) => rows.get(id) ?? null,
    put: async (row: any) => void rows.set(row.id, row),
    all: async () => [...rows.values()],
  }
  let seq = 0
  let tick = 0
  const deps = {
    storage,
    observations,
    randomId: () => `id-${++seq}`,
    now: () => new Date(Date.UTC(2026, 11, 8, 8, 0, tick++)).toISOString(),
  }
  return {
    rows,
    // 每次调用相当于页面被系统回收后重新打开：JS 状态重来，本机数据还在
    open: () => (createFieldNotebook as any)(deps),
  }
}

describe('移动巡查 - 定位归属', () => {
  it('北闸旧定位晚到且页面已回收：不挂到南闸观察，进入待补采', async () => {
    const device = makeDevice()
    let nb = device.open()
    // 北闸 P01 发起定位
    nb.updateDraft({ site: '北闸 P01' })
    const { fixId: northFix } = nb.requestLocation()
    // 等待定位期间改填南闸 P02 并拍下南闸现场
    nb.updateDraft({ site: '南闸 P02', note: '南闸现场照片与水位' })
    const { fixId: southFix } = nb.requestLocation()
    // 南闸新坐标先返回 → 绑定的是南闸点位，写进草稿
    const rSouth = await nb.deliverLocation(southFix, south)
    expect(rSouth.target).toEqual({ kind: 'draft', id: nb.getDraft().id })
    // 保存南闸交班材料
    const obs = await nb.submitDraft()
    expect(obs.site).toBe('南闸 P02')
    expect(obs.point).toEqual(south)
    // 原页面被系统回收后重新打开
    nb = device.open()
    // 北闸旧定位此刻才返回
    const rNorth = await nb.deliverLocation(northFix, north)
    expect(rNorth.duplicate).toBe(false)
    expect(rNorth.target).toEqual({ kind: 'orphan', id: northFix })
    // 南闸交班材料只能带南闸实际核验过的位置
    const stored = await device.rows.get(obs.id)
    expect(stored.point).toEqual(south)
    expect(stored.pointMeta.fixId).toBe(southFix)
    expect(stored.pointMeta.site).toBe('南闸 P02')
    // 北闸那次采集没有丢：待补采里能找回，归属北闸 P01
    const reclaims = nb.listReclaims()
    expect(reclaims).toHaveLength(1)
    expect(reclaims[0].fixId).toBe(northFix)
    expect(reclaims[0].site).toBe('北闸 P01')
    expect(reclaims[0].point).toEqual(north)
    // 当前草稿（南闸交班）不被旧定位污染
    expect(nb.getDraft().point).toBeNull()
  })

  it('北闸经办人可找回待补采的定位并补办，且只能补办一次', async () => {
    const device = makeDevice()
    let nb = device.open()
    nb.updateDraft({ site: '北闸 P01' })
    const { fixId: northFix } = nb.requestLocation()
    nb.updateDraft({ site: '南闸 P02', note: '南闸现场' })
    const obs = await nb.submitDraft()
    nb = device.open()
    await nb.deliverLocation(northFix, north)
    // 补办：定位填回表单，归属北闸 P01
    const draft = nb.reclaim(northFix)
    expect(draft.site).toBe('北闸 P01')
    expect(draft.point).toEqual(north)
    nb.updateDraft({ note: '补办：北闸防浪墙检查' })
    const row = await nb.submitDraft()
    expect(row.site).toBe('北闸 P01')
    expect(row.point).toEqual(north)
    expect(row.pointMeta.fixId).toBe(northFix)
    expect(nb.listReclaims()).toHaveLength(0)
    // 同一次采集不能重复补办
    expect(nb.reclaim(northFix)).toBeNull()
    // 南闸观察不受影响
    expect((await device.rows.get(obs.id)).point).toBeNull()
  })

  it('北闸见证材料已写进本机日志时，晚到的定位补进那条观察', async () => {
    const device = makeDevice()
    let nb = device.open()
    nb.updateDraft({ site: '北闸 P01', note: '北闸防浪墙' })
    const { fixId } = nb.requestLocation()
    // 定位未回先保存：见证材料已在本机日志
    const obs = await nb.submitDraft()
    expect(obs.point).toBeNull()
    // 页面回收重开后旧定位才返回
    nb = device.open()
    const receipt = await nb.deliverLocation(fixId, north)
    expect(receipt.target).toEqual({ kind: 'observation', id: obs.id })
    const stored = await device.rows.get(obs.id)
    expect(stored.point).toEqual(north)
    expect(stored.pointMeta.fixId).toBe(fixId)
    // 已补进日志，不应再出现待补采
    expect(nb.listReclaims()).toHaveLength(0)
  })

  it('同一回调重复投递幂等；撤回南闸坐标后回执仍指向原观察', async () => {
    const device = makeDevice()
    let nb = device.open()
    nb.updateDraft({ site: '北闸 P01' })
    const { fixId: northFix } = nb.requestLocation()
    nb.updateDraft({ site: '南闸 P02', note: '南闸现场' })
    const { fixId: southFix } = nb.requestLocation()
    await nb.deliverLocation(southFix, south)
    const obs = await nb.submitDraft()
    nb = device.open()
    const first = await nb.deliverLocation(northFix, north)
    // 再把同一北闸回调投递一次
    const again = await nb.deliverLocation(northFix, north)
    expect(again.duplicate).toBe(true)
    expect(again.target).toEqual(first.target)
    expect(nb.listReclaims()).toHaveLength(1)
    // 撤回南闸新坐标
    const withdrawn = await nb.withdrawObservationPoint(obs.id)
    expect(withdrawn.point).toBeNull()
    expect(withdrawn.pointMeta.withdrawn).toBe(true)
    // 南闸回调重复投递也不会把坐标挂回去
    const southAgain = await nb.deliverLocation(southFix, south)
    expect(southAgain.duplicate).toBe(true)
    expect((await device.rows.get(obs.id)).point).toBeNull()
    // 核对两份回执：导出入口与补采入口指向同一次观察/同一次采集
    const data = await nb.exportRows()
    const exported = data.observations.find((row: any) => row.id === obs.id)
    expect(exported.point).toBeNull()
    expect(exported.pointMeta.fixId).toBe(southFix)
    expect(exported.pointMeta.withdrawn).toBe(true)
    const reclaimEntry = data.reclaims.find((fix: any) => fix.fixId === northFix)
    expect(reclaimEntry.site).toBe('北闸 P01')
    expect(reclaimEntry.target).toEqual(first.target)
  })

  it('等待定位期间改点位：同一会话内旧定位也不挂到新点位的观察上', async () => {
    const device = makeDevice()
    const nb = device.open()
    nb.updateDraft({ site: '北闸 P01' })
    const { fixId } = nb.requestLocation()
    nb.updateDraft({ site: '南闸 P02', note: '南闸现场' })
    // 页面没被回收，只是点位改了：旧定位依然不能进当前草稿
    const receipt = await nb.deliverLocation(fixId, north)
    expect(receipt.target.kind).toBe('orphan')
    expect(nb.getDraft().point).toBeNull()
    const obs = await nb.submitDraft()
    expect(obs.point).toBeNull()
  })

  it('草稿已挂坐标后改点位：坐标摘下转入待补采，不跟随新点位保存', async () => {
    const device = makeDevice()
    const nb = device.open()
    nb.updateDraft({ site: '北闸 P01' })
    const { fixId } = nb.requestLocation()
    await nb.deliverLocation(fixId, north)
    expect(nb.getDraft().point).toEqual(north)
    const { detached } = nb.updateDraft({ site: '南闸 P02' })
    expect(detached).toBe(true)
    expect(nb.getDraft().point).toBeNull()
    const obs = await nb.submitDraft()
    expect(obs.point).toBeNull()
    const reclaims = nb.listReclaims()
    expect(reclaims).toHaveLength(1)
    expect(reclaims[0].site).toBe('北闸 P01')
    expect(reclaims[0].point).toEqual(north)
  })

  it('页面回收后点位未改：晚到的定位仍写回当初的草稿', async () => {
    const device = makeDevice()
    let nb = device.open()
    nb.updateDraft({ site: '北闸 P01', note: '北闸防浪墙' })
    const { fixId } = nb.requestLocation()
    nb = device.open()
    const receipt = await nb.deliverLocation(fixId, north)
    expect(receipt.target.kind).toBe('draft')
    expect(nb.getDraft().point).toEqual(north)
  })

  it('台账里没有的回调：归属不明，按待补采留存而不进当前草稿', async () => {
    const device = makeDevice()
    const nb = device.open()
    nb.updateDraft({ site: '南闸 P02' })
    const receipt = await nb.deliverLocation('ghost-fix', north)
    expect(receipt.target.kind).toBe('orphan')
    expect(nb.getDraft().point).toBeNull()
    expect(nb.listReclaims()).toHaveLength(1)
  })
})
