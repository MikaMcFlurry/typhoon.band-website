export default function Notice({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <main className="mx-gate">
      <div className="mx-gate-box">
        <h1 className="h-stage-sm">{title}</h1>
        <p className="copy mt-4">{children}</p>
      </div>
    </main>
  );
}
