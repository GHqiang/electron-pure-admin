import { randomUUID } from "node:crypto";
import {
  mkdirSync, readFileSync, renameSync, rmSync, writeFileSync
} from "node:fs";
import { dirname, join } from "node:path";

export function sharedDeviceId(file: string) {
  const read = () => {
    const id = String(JSON.parse(readFileSync(file, "utf8"))?.deviceId || "").trim();
    if (!/^[A-Za-z0-9._:-]{1,64}$/.test(id)) throw new Error("设备标识无效");
    return id;
  };
  const generated = `d-${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const payload = JSON.stringify({ deviceId: generated, createdAt: new Date().toISOString() });
  try {
    mkdirSync(dirname(file), { recursive: true });
    try {
      writeFileSync(file, payload, { flag: "wx" });
      return generated;
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
    }
    for (let attempt = 0; attempt < 40; attempt++) {
      try { return read(); } catch {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    const guard = `${file}.repair`;
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(guard);
    } catch (error: any) {
      if (error.code !== "EEXIST") throw error;
      for (let i = 0; i < 40; i++) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
        try { return read(); } catch { /* 等待修复者发布 */ }
      }
      throw error;
    }
    try {
      try { return read(); } catch (error: any) {
        if (error.code) throw error;
      }
      writeFileSync(tmp, payload, { flag: "wx" });
      renameSync(tmp, file);
      return generated;
    } finally {
      try { rmSync(tmp, { force: true }); } catch { /* 仅本次候选 */ }
      try { rmSync(guard, { recursive: true, force: true }); } catch { /* 不覆盖已发布标识 */ }
    }
  } catch (error) {
    console.warn("[实例隔离] 无法取得共享设备号，使用临时设备号", error);
    return generated;
  }
}

// 整目录发布，其他进程不会观察到只有目录、没有 owner.json 的中间状态。
export function claimLocalLock(dir: string, payload: string, isAlive: (owner: any) => boolean) {
  const tmp = `${dir}.${randomUUID()}.new`;
  const retired = `${dir}.${randomUUID()}.old`;
  const guard = join(dir, "recovering");
  let recovering = false;
  try {
    mkdirSync(dirname(dir), { recursive: true });
    mkdirSync(tmp);
    writeFileSync(join(tmp, "owner.json"), payload);
    try {
      renameSync(tmp, dir);
      return true;
    } catch {
      // 只允许一个回收者在旧目录内复核并隔离它。
      mkdirSync(guard);
      recovering = true;
    }
    let owner;
    try {
      owner = JSON.parse(readFileSync(join(dir, "owner.json"), "utf8"));
    } catch (error: any) {
      if (!(error instanceof SyntaxError) && error.code !== "ENOENT") throw error;
    }
    if (owner && isAlive(owner)) return false;
    renameSync(dir, retired);
    recovering = false;
    renameSync(tmp, dir);
    return true;
  } catch (error: any) {
    if (error.code !== "EEXIST") console.warn("[实例隔离] 锁竞争或取锁失败", error.code);
    return false;
  } finally {
    if (recovering) {
      try { rmSync(guard, { recursive: true, force: true }); } catch { /* 拒绝竞争 */ }
    }
    for (const path of [tmp, retired]) {
      try { rmSync(path, { recursive: true, force: true }); } catch { /* 仅本次唯一目录 */ }
    }
  }
}
