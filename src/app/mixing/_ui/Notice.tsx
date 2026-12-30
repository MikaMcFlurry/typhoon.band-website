export default function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-gate">
      <div className="mx-gate-box">
        <p className="mono-cap text-chalk-2">Typhoon · Mix-Review</p>
        <h1 className="h-stage-sm mt-3">{title}</h1>
        <p className="copy mt-4">{children}</p>
      </div>
    </main>
  );
}
