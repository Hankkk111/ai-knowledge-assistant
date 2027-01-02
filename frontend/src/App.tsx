import { useState, useRef, useEffect } from "react";
import type { Message } from "./types";
import { MAX_QUERY_LENGTH, sendMessage } from "./api";
import { describeChatError } from "./errors";
import { formatCharactersLeft, formatDocumentLabel, formatMessageCount } from "./format";
import { dropFailedQuestion, isBlankQuery, restoreFailedQuestion } from "./messages";
import { chooseScrollBehavior } from "./motion";

// Show the remaining-characters hint once the query gets close to the limit.
const LENGTH_HINT_THRESHOLD = MAX_QUERY_LENGTH - 200;
const LENGTH_HINT_ID = "question-length-hint";

export default function App() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  // A blank question (including one of only zero-width characters) is
  // ignored on submit, so don't present the button as clickable for one.
  const canSubmit = !loading && !isBlankQuery(input);
  const showLengthHint = input.length >= LENGTH_HINT_THRESHOLD;

  // Also follow the "searching…" indicator and the error message, which are
  // rendered below the last message: in a long conversation they would
  // otherwise appear out of view, leaving no visible sign that a question is
  // being answered or that it failed. Smooth scrolling is skipped for users
  // who prefer reduced motion.
  useEffect(() => {
    bottomRef.current?.scrollIntoView({
      behavior: chooseScrollBehavior(window.matchMedia?.bind(window)),
    });
  }, [messages, loading, error]);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const query = input.trim();
    if (isBlankQuery(query) || loading) return;

    setMessages((prev) => [...prev, { role: "user", content: query }]);
    setInput("");
    // Clicking "Ask" moves focus to the button, which is then disabled
    // because the input is empty, so focus fell back to the page and the
    // next question (or a retry after an error) needed another click in the
    // box first. Keep the cursor in the question box instead.
    inputRef.current?.focus();
    setLoading(true);
    setError(null);

    try {
      const res = await sendMessage(query);
      setMessages((prev) => [
        ...prev,
        { role: "assistant", content: res.answer, sources: res.sources },
      ]);
    } catch (err) {
      // Put the question back in the box so it can be retried or edited
      // without retyping it, unless the user has already started a new one
      // (see restoreFailedQuestion), and take it out of the conversation so a
      // retry doesn't list it twice.
      setMessages((prev) => dropFailedQuestion(prev, query));
      setInput((current) => restoreFailedQuestion(current, query));
      setError(describeChatError(err, navigator.onLine));
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="min-h-screen bg-ink text-paper flex flex-col">
      <header className="border-b border-white/10 px-6 py-4">
        <div className="max-w-2xl mx-auto flex items-center justify-between">
          <h1 className="font-serif text-lg tracking-tight">Knowledge Assistant</h1>
          <span className="text-xs text-paper/50 font-mono">
            {formatMessageCount(messages.length)}
          </span>
        </div>
      </header>

      <main className="flex-1 overflow-y-auto px-6 py-8">
        <div className="max-w-2xl mx-auto flex flex-col gap-8">
          {messages.length === 0 && (
            <p className="text-paper/40 font-serif text-lg leading-relaxed">
              Ask a question about your documents. Answers are grounded in the
              sources you've indexed, with citations attached.
            </p>
          )}

          {/* A live log, so screen readers announce each new answer when it
              arrives. "searching…" and errors are announced on their own,
              but the answer itself was added silently, leaving no cue that
              the question had been answered. Rendered even when empty,
              because a live region added together with its first content
              is often not announced. */}
          <div role="log" aria-label="Conversation" className="flex flex-col gap-8">
            {messages.map((msg, i) => (
              <div key={i}>
                {msg.role === "user" ? (
                  // break-words: a long URL or identifier in a question,
                  // answer or snippet would otherwise overflow the column
                  // and force horizontal scrolling on narrow screens.
                  <p className="text-paper/90 break-words">
                    <span className="text-amber font-mono text-xs mr-2">you</span>
                    {msg.content}
                  </p>
                ) : (
                  <div>
                    {/* Answers often come back as paragraphs or numbered
                        lists; keep their line breaks instead of letting HTML
                        collapse them into one block of text. pre-wrap rather
                        than pre-line, so the leading spaces that indent a
                        nested list item or a code line are kept too
                        (parseChatResponse trims the answer, so there is no
                        stray blank line at its start or end). */}
                    <p className="font-serif text-lg leading-relaxed text-paper whitespace-pre-wrap break-words">
                      {msg.content}
                    </p>
                    {msg.sources && msg.sources.length > 0 && (
                      // A labelled list, so screen readers announce the
                      // snippets as the answer's sources (and how many there
                      // are) instead of reading them on as more answer text.
                      // role="list" is kept explicitly because Safari drops
                      // list semantics from lists styled with list-style: none,
                      // which Tailwind's preflight applies to every <ul>.
                      <ul
                        role="list"
                        aria-label="Sources"
                        className="mt-3 border-l-2 border-amber/40 pl-3 flex flex-col gap-1.5"
                      >
                        {msg.sources.map((s, j) => (
                          <li key={j} className="text-xs text-paper/50 font-mono leading-relaxed break-words">
                            {/* Name the document so snippets from different
                                sources can be told apart. */}
                            <span className="text-amber/70 mr-2" title={s.documentId}>
                              {formatDocumentLabel(s.documentId)}
                            </span>
                            {s.snippet}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}
              </div>
            ))}
          </div>

          {/* Announce progress and failures to screen readers, which would
              otherwise get no feedback after submitting a question. The
              status region stays in the page and only its text changes, for
              the same reason as the log above: a role="status" element
              inserted together with "searching…" is often not announced.
              empty:hidden keeps the idle, empty region from adding a gap. */}
          <p role="status" className="text-paper/40 font-mono text-xs empty:hidden">
            {loading && "searching…"}
          </p>

          {error && (
            <p role="alert" className="text-red-400/80 text-sm">{error}</p>
          )}

          <div ref={bottomRef} />
        </div>
      </main>

      <form onSubmit={handleSubmit} className="border-t border-white/10 px-6 py-4">
        <div className="max-w-2xl mx-auto flex gap-3">
          <input
            ref={inputRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="Ask something…"
            aria-label="Question"
            // Tie the input to the characters-left hint while it is shown,
            // so screen readers announce the limit along with the field.
            aria-describedby={showLengthHint ? LENGTH_HINT_ID : undefined}
            maxLength={MAX_QUERY_LENGTH}
            // Every question is new, so the browser's form history dropdown
            // of past entries would only cover the conversation above.
            autoComplete="off"
            // Pressing Enter sends the question, so have on-screen keyboards
            // label that key "Send" rather than "Go" or a return arrow.
            enterKeyHint="send"
            className="flex-1 bg-panel border border-white/10 rounded-sm px-4 py-2.5 text-paper placeholder:text-paper/30 outline-none focus:border-amber/50 transition-colors"
          />
          <button
            type="submit"
            disabled={!canSubmit}
            className="px-5 py-2.5 bg-amber text-ink font-medium rounded-sm hover:bg-amber/90 disabled:opacity-40 transition-colors"
          >
            Ask
          </button>
        </div>
        {showLengthHint && (
          <p
            id={LENGTH_HINT_ID}
            className="max-w-2xl mx-auto mt-2 text-xs text-paper/50 font-mono text-right"
          >
            {formatCharactersLeft(MAX_QUERY_LENGTH - input.length)}
          </p>
        )}
      </form>
    </div>
  );
}
