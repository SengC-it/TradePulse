"use client";

import { useSyncExternalStore } from "react";
import { formatDateTime } from "@/lib/dashboard/presenters";

export function Expiry({ until }: { until: string }) {
  const end = Date.parse(until);
  const valid = Number.isFinite(end);
  // Start with a neutral server label. Re-check on tab restore and wall-clock changes.
  const label = useSyncExternalStore(
    notify => {
      if (!valid) return () => {};
      let timer: ReturnType<typeof setTimeout>;
      const update = () => {
        clearTimeout(timer);
        const left = end - Date.now();
        if (left > 0) timer = setTimeout(update, Math.min(30_000, left));
        notify();
      };
      update();
      document.addEventListener("visibilitychange", update);
      window.addEventListener("pageshow", update);
      return () => {
        clearTimeout(timer);
        document.removeEventListener("visibilitychange", update);
        window.removeEventListener("pageshow", update);
      };
    },
    () => !valid ? "截止未知" : Date.now() >= end ? "已过期" : "参考期内",
    () => valid ? "请核对截止时间" : "截止未知",
  );
  return <div className="reference-expiry">
    <span className={"status-badge " + (label === "参考期内" ? "status-neutral" : "status-warning")} aria-live="polite">{label}</span>
    {valid && <time dateTime={until}>{formatDateTime(until)} UTC+8</time>}
  </div>;
}
