import { useEffect, useState, type ReactNode } from "react";
import { mergeRecentDocuments, useWorkspace, type RecentDocument } from "../lib/workspace";
import { useDoc } from "../lib/store";
import { newDocumentGuarded, openDocument } from "../lib/documents";
import { languagePatch, type LangCode } from "../lib/languages";

const LOCAL_RECENTS_KEY = "harfsaz.recents.local";

function readLocalRecents(): RecentDocument[] {
    try {
        const entries = JSON.parse(localStorage.getItem(LOCAL_RECENTS_KEY) ?? "[]");
        return Array.isArray(entries)
        ? entries
        .filter(
            (item): item is RecentDocument =>
            item &&
            typeof item.path === "string" &&
            typeof item.name === "string" &&
            Number.isFinite(item.openedAt) &&
            typeof item.language === "string" &&
            Number.isInteger(item.pages) &&
            item.pages > 0
        )
        .slice(0, 24)
        : [];
    } catch {
        return [];
    }
}

function persistLocalRecents(recents: RecentDocument[]) {
    try {
        localStorage.setItem(LOCAL_RECENTS_KEY, JSON.stringify(recents));
    } catch {
        /* Recent history must not prevent saving or opening a document. */
    }
}

export function LocalWorkspace({ children }: { children: ReactNode }) {
    const view = useWorkspace((s) => s.view);
    const setView = useWorkspace((s) => s.setView);

    const [recents, setRecents] = useState<RecentDocument[]>(() => readLocalRecents());
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [query, setQuery] = useState("");

    const dirty = useDoc((s) => s.dirty);
    const filePath = useDoc((s) => s.filePath);
    const fileName = useDoc((s) => s.fileName);
    const hasDocument = dirty || !!filePath;

    function remember(entry: RecentDocument) {
        setRecents((prev) => {
            const next = mergeRecentDocuments(prev, entry);
            persistLocalRecents(next);
            return next;
        });
    }

    function forget(path: string) {
        setRecents((prev) => {
            const next = prev.filter((entry) => entry.path !== path);
            persistLocalRecents(next);
            return next;
        });
    }

    useEffect(() => {
        return useDoc.subscribe((state, previous) => {
            if (
                state.filePath &&
                (state.filePath !== previous.filePath ||
                state.lastSavedAt !== previous.lastSavedAt ||
                state.documentEpoch !== previous.documentEpoch)
            ) {
                remember({
                    path: state.filePath,
                    name: state.fileName,
                    openedAt: Date.now(),
                         pages: state.pages.length,
                         language: state.pages[0]?.frames[0]?.lang ?? "ur",
                });
            }
        });
    }, []);

    async function open(path?: string) {
        setBusy(true);
        setError("");
        try {
            if (await openDocument(path)) setView("editor");
        } catch (e) {
            setError(String(e));
        } finally {
            setBusy(false);
        }
    }

    function create(lang: LangCode) {
        if (!newDocumentGuarded()) return;
        const selected = useDoc.getState().getSelectedFrame();
        if (selected) {
            useDoc
            .getState()
            .updateFrame(selected.page.id, selected.frame.id, {
                ...languagePatch(lang),
                         text: "",
                         html: "",
            });
        }
        setView("editor");
    }

    const visible = recents.filter((item) =>
    item.name.toLowerCase().includes(query.toLowerCase())
    );

    return (
        <>
        <div hidden={view !== "workspace"} className="desktop-workspace" dir="ltr">
        <aside className="workspace-sidebar">
        <div className="workspace-brand">
        <img src={`${import.meta.env.BASE_URL}logo.png`} alt="" />
        <strong>Harfsaz</strong>
        </div>
        <nav aria-label="Workspace">
        <button
        className="workspace-nav-active"
        aria-current="page"
        onClick={() => setView("workspace")}
        >
        Documents
        </button>
        </nav>
        </aside>

        <main className="workspace-main">
        <header className="workspace-heading">
        <div>
        <p className="workspace-eyebrow">YOUR WORKSPACE</p>
        <h1>Make room for your words.</h1>
        <p>Create a document or pick up where you left off.</p>
        </div>
        <button className="workspace-open" disabled={busy} onClick={() => open()}>
        Open document <span aria-hidden="true">↗</span>
        </button>
        </header>

        {error && (
            <p role="alert" className="workspace-error">
            {error}
            </p>
        )}

        <section aria-labelledby="new-document-heading">
        <div className="workspace-section-heading">
        <h2 id="new-document-heading">Start a new document</h2>
        <span>A4 · Blank page</span>
        </div>
        <div className="new-document-grid">
        {(
            [
                { lang: "ur", name: "Urdu", sample: "اردو", detail: "Nastaliq" },
          { lang: "ar", name: "Arabic", sample: "العربية", detail: "Naskh" },
          { lang: "fa", name: "Persian", sample: "فارسی", detail: "Persian text" },
            ] as const
        ).map((item) => (
            <button
            key={item.lang}
            className="new-document-card"
            disabled={busy}
            onClick={() => create(item.lang)}
            >
            <span
            className={`document-script script-${item.lang}`}
            lang={item.lang}
            dir="rtl"
            >
            {item.sample}
            </span>
            <span className="document-card-label">
            <span>
            <strong>{item.name}</strong>
            <small>{item.detail}</small>
            </span>
            <span aria-hidden="true">＋</span>
            </span>
            </button>
        ))}
        </div>
        </section>

        {hasDocument && (
            <button className="resume-document" onClick={() => setView("editor")}>
            <span>
            Continue editing <strong>{fileName}</strong>
            {dirty ? " · Unsaved changes" : ""}
            </span>
            <span aria-hidden="true">→</span>
            </button>
        )}

        <section className="recent-section" aria-labelledby="recent-heading">
        <div className="workspace-section-heading">
        <h2 id="recent-heading">Recent documents</h2>
        <input
        aria-label="Search recent documents"
        type="search"
        placeholder="Find a document…"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        />
        </div>

        {visible.length ? (
            <ul className="recent-list">
            {visible.map((item) => (
                <li key={item.path}>
                <button
                className="recent-open"
                disabled={busy}
                onClick={() => open(item.path)}
                title={item.path}
                >
                <span className="recent-page" aria-hidden="true">
                ¶
                </span>
                <span className="recent-name">
                <strong>{item.name}</strong>
                <small>
                {item.pages} {item.pages === 1 ? "page" : "pages"} ·{" "}
                {item.language.toUpperCase()}
                </small>
                </span>
                <time dateTime={new Date(item.openedAt).toISOString()}>
                {new Date(item.openedAt).toLocaleDateString(undefined, {
                    month: "short",
                    day: "numeric",
                })}
                </time>
                </button>
                <button
                className="recent-remove"
                aria-label={`Remove ${item.name} from recent documents`}
                title="Remove from history; keep the file"
                onClick={() => forget(item.path)}
                >
                ×
                </button>
                </li>
            ))}
            </ul>
        ) : (
            <div className="workspace-empty">
            <span aria-hidden="true">▤</span>
            <h3>{query ? "No matching documents" : "Your next page starts here"}</h3>
            <p>
            {query
                ? "Try another name."
                : "Documents you open or save will appear here. Open an existing file or create your first document above."}
                </p>
                </div>
        )}

        <p className="workspace-note">
        Recent documents are stored on this computer. Removing an item from this list does
        not delete the file.
        </p>
        </section>
        </main>
        </div>
        <div hidden={view !== "editor"} style={{ height: "100%" }}>
        {children}
        </div>
        </>
    );
}
