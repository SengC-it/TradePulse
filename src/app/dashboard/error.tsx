"use client";

export default function DashboardError({ reset }: Readonly<{ reset: () => void }>) {
  return (
    <section className="panel-card" role="alert">
      <h1>数据读取失败</h1>
      <p>当前无法确认信号、统计和运行状态。请重试，不要将本页视为无信号或系统正常。</p>
      <button type="button" onClick={reset}>重新读取</button>
    </section>
  );
}
