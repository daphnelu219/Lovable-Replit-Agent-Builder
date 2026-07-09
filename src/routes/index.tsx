import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { useEffect } from "react";
import { reportLovableError } from "../lib/lovable-error-reporting";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Bridge — Sync Lovable web apps with Replit mobile apps" },
      {
        name: "description",
        content:
          "Bridge is an orchestration agent that keeps your Lovable web app and Replit mobile app in sync — features, changes, and context flow both ways via MCP.",
      },
      { property: "og:title", content: "Bridge — Lovable ⇄ Replit agent" },
      {
        property: "og:description",
        content:
          "Trigger from Lovable, build in Replit. One agent keeps web and mobile in lockstep.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: Landing,
  errorComponent: ErrorView,
  notFoundComponent: () => <div className="p-10">Not found</div>,
});

function ErrorView({ error, reset }: { error: Error; reset: () => void }) {
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "index_route" });
  }, [error]);
  return (
    <div className="p-10">
      <p className="mb-4 text-sm text-muted-foreground">{error.message}</p>
      <button
        onClick={() => {
          router.invalidate();
          reset();
        }}
        className="rounded-md bg-primary px-4 py-2 text-sm text-primary-foreground"
      >
        Try again
      </button>
    </div>
  );
}

function Landing() {
  return (
    <main className="min-h-screen bg-background text-foreground">
      {/* Nav */}
      <header className="mx-auto flex max-w-6xl items-center justify-between px-6 py-6">
        <div className="flex items-center gap-2">
          <div className="grid h-8 w-8 place-items-center rounded-md bg-foreground text-background text-sm font-bold">
            B
          </div>
          <span className="font-semibold tracking-tight">Bridge</span>
        </div>
        <nav className="hidden gap-8 text-sm text-muted-foreground md:flex">
          <a href="#how" className="hover:text-foreground">How it works</a>
          <a href="#flow" className="hover:text-foreground">Flow</a>
          <a href="#faq" className="hover:text-foreground">FAQ</a>
        </nav>
        <Link
          to="/workspace"
          className="rounded-md bg-foreground px-4 py-2 text-sm font-medium text-background hover:opacity-90"
        >
          Open workspace
        </Link>
      </header>

      {/* Hero */}
      <section className="mx-auto max-w-6xl px-6 pt-16 pb-24 md:pt-24">
        <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-border bg-muted px-3 py-1 text-xs text-muted-foreground">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
          Orchestration agent · Lovable ⇄ Replit
        </div>
        <h1 className="max-w-3xl text-4xl font-semibold tracking-tight md:text-6xl">
          Ship the same feature to web and mobile.{" "}
          <span className="text-muted-foreground">Once.</span>
        </h1>
        <p className="mt-6 max-w-2xl text-lg text-muted-foreground">
          Bridge is an agent you trigger from Lovable. It reads the change,
          plans the equivalent work in your Replit mobile app, and applies it
          — using MCP on both sides. Then it does the reverse too.
        </p>
        <div className="mt-8 flex flex-wrap gap-3">
          <Link
            to="/workspace"
            className="rounded-md bg-foreground px-5 py-3 text-sm font-medium text-background hover:opacity-90"
          >
            Open workspace
          </Link>
          <a
            href="#how"
            className="rounded-md border border-border px-5 py-3 text-sm font-medium hover:bg-muted"
          >
            See how it works
          </a>
        </div>
      </section>

      {/* Flow diagram */}
      <section id="flow" className="border-y border-border bg-muted/40">
        <div className="mx-auto grid max-w-6xl grid-cols-1 items-stretch gap-4 px-6 py-16 md:grid-cols-[1fr_auto_1fr_auto_1fr]">
          <Card title="Lovable" subtitle="Web app" tag="Source of change" />
          <Arrow />
          <Card title="Bridge agent" subtitle="Plans · translates · applies" tag="MCP orchestration" highlight />
          <Arrow />
          <Card title="Replit" subtitle="Mobile app" tag="Applied in sync" />
        </div>
      </section>

      {/* How it works */}
      <section id="how" className="mx-auto max-w-6xl px-6 py-24">
        <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">
          How it works
        </h2>
        <p className="mt-3 max-w-2xl text-muted-foreground">
          Two MCP connections. One agent. Bidirectional sync between your web
          and mobile codebases.
        </p>

        <div className="mt-12 grid gap-6 md:grid-cols-3">
          <Step
            n="01"
            title="Trigger from Lovable"
            body="Make a change in your Lovable web app and hand it to Bridge with one click."
          />
          <Step
            n="02"
            title="Agent reads both sides"
            body="Bridge uses MCP to inspect your Lovable project and your Replit mobile repo, then plans equivalent edits."
          />
          <Step
            n="03"
            title="Applies + verifies"
            body="Changes land in Replit as commits. Bridge reports diffs back to Lovable so both stay aligned."
          />
        </div>
      </section>

      {/* FAQ */}
      <section id="faq" className="border-t border-border">
        <div className="mx-auto max-w-3xl px-6 py-24">
          <h2 className="text-3xl font-semibold tracking-tight">FAQ</h2>
          <div className="mt-8 divide-y divide-border">
            <Faq
              q="Does it only go one direction?"
              a="No. Trigger from either side — Bridge can port a Replit mobile change back into your Lovable web app too."
            />
            <Faq
              q="What does it use to make changes?"
              a="MCP servers on both platforms. Bridge is an orchestrator on top; it doesn't replace either tool."
            />
            <Faq
              q="Do I need to write mappings?"
              a="No. Bridge infers the equivalent surface (components, routes, state) from both codebases and proposes the changes for review."
            />
          </div>
        </div>
      </section>

      {/* Waitlist */}
      <section id="waitlist" className="border-t border-border bg-foreground text-background">
        <div className="mx-auto max-w-4xl px-6 py-20 text-center">
          <h2 className="text-3xl font-semibold tracking-tight md:text-4xl">
            Stop porting features by hand.
          </h2>
          <p className="mx-auto mt-4 max-w-xl text-background/70">
            Join the early access list. We'll reach out when Bridge is ready to
            connect to your Lovable and Replit projects.
          </p>
          <form
            className="mx-auto mt-8 flex max-w-md gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              alert("Thanks — we'll be in touch.");
            }}
          >
            <input
              type="email"
              required
              placeholder="you@company.com"
              className="flex-1 rounded-md border border-background/20 bg-background/10 px-4 py-3 text-sm text-background placeholder:text-background/50 focus:outline-none focus:ring-2 focus:ring-background/30"
            />
            <button className="rounded-md bg-background px-5 py-3 text-sm font-medium text-foreground hover:opacity-90">
              Join
            </button>
          </form>
        </div>
      </section>

      <footer className="mx-auto max-w-6xl px-6 py-10 text-sm text-muted-foreground">
        © {new Date().getFullYear()} Bridge. An orchestration agent for Lovable and Replit.
      </footer>
    </main>
  );
}

function Card({
  title,
  subtitle,
  tag,
  highlight,
}: {
  title: string;
  subtitle: string;
  tag: string;
  highlight?: boolean;
}) {
  return (
    <div
      className={`flex flex-col justify-between rounded-xl border p-6 ${
        highlight
          ? "border-foreground bg-background shadow-sm"
          : "border-border bg-background"
      }`}
    >
      <div className="text-xs uppercase tracking-wider text-muted-foreground">
        {tag}
      </div>
      <div className="mt-6">
        <div className="text-xl font-semibold">{title}</div>
        <div className="text-sm text-muted-foreground">{subtitle}</div>
      </div>
    </div>
  );
}

function Arrow() {
  return (
    <div className="hidden items-center justify-center text-muted-foreground md:flex">
      <svg width="32" height="16" viewBox="0 0 32 16" fill="none">
        <path d="M0 8h30M24 2l6 6-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </div>
  );
}

function Step({ n, title, body }: { n: string; title: string; body: string }) {
  return (
    <div className="rounded-xl border border-border p-6">
      <div className="text-xs font-mono text-muted-foreground">{n}</div>
      <div className="mt-3 text-lg font-semibold">{title}</div>
      <p className="mt-2 text-sm text-muted-foreground">{body}</p>
    </div>
  );
}

function Faq({ q, a }: { q: string; a: string }) {
  return (
    <div className="py-5">
      <div className="font-medium">{q}</div>
      <div className="mt-1 text-sm text-muted-foreground">{a}</div>
    </div>
  );
}
