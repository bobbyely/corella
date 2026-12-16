import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { KcEvent } from "@corella/shared";
import { latestUsage } from "@corella/shared";
import { FOLD_AFTER, buildRows, clockLabel, currentTurnStart, languageFor, openAskKeys, toolContent, toolSubtitle, turnTimes } from "../timeline.ts";

const ev = (e: Partial<KcEvent> & { type: KcEvent["type"] }, seq: number): KcEvent =>
  ({ seq, ts: 0, ...e }) as KcEvent;

const tool = (seq: number, id: string, status: string, title = "Read") =>
  ev({ type: "tool_call", toolCallId: id, title, kind: "read", status, raw: {} } as never, seq);

describe("buildRows", () => {
  it("merges consecutive agent text so flush boundaries are invisible", () => {
    const rows = buildRows([
      ev({ type: "agent_text", text: "PROBE" } as never, 1),
      ev({ type: "agent_text", text: "_OK" } as never, 2),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.kind === "agent" && rows[0]!.text, "PROBE_OK");
  });

  it("quiets text the agent kept working after, not the answer it ends on", () => {
    const rows = buildRows([
      ev({ type: "agent_text", text: "I will check." } as never, 1),
      tool(2, "t1", "completed"),
      ev({ type: "agent_text", text: "The answer." } as never, 3),
    ]);
    // The words on the way fold in with the work; the answer stays out, bright.
    const work = rows.find((r) => r.kind === "work");
    assert.ok(work?.kind === "work" && work.children[0]?.kind === "agent" && work.children[0].interim);
    const answer = rows.at(-1);
    assert.ok(answer?.kind === "agent" && answer.text === "The answer." && !answer.interim);
  });

  it("folds a finished turn's working away, leaving the answer", () => {
    const turn = [
      ev({ type: "user_message", text: "Q" } as never, 1),
      ev({ type: "agent_text", text: "I will check." } as never, 2),
      tool(3, "t1", "completed"),
      ev({ type: "agent_text", text: "The answer." } as never, 4),
    ];
    // Still running: the words on the way fold in as soon as work follows them.
    assert.deepEqual(buildRows(turn).map((r) => r.kind), ["user", "work", "agent"]);
    assert.deepEqual(buildRows(turn.slice(0, 3)).map((r) => r.kind), ["user", "work"]);
    // Over: one work line, then the answer.
    const done = buildRows([...turn, ev({ type: "turn_end" } as never, 5)]);
    assert.deepEqual(done.map((r) => r.kind), ["user", "work", "agent", "divider"]);
    const work = done[1]!;
    assert.ok(work.kind === "work" && work.tools === 1 && work.messages === 1);
    assert.ok(work.kind === "work" && !work.live, "a finished turn's work is not live");
    const running = buildRows(turn.slice(0, 3)).at(-1)!;
    assert.ok(running.kind === "work" && running.live, "the newest work in a running turn is live");
  });

  it("never quiets the turn's last text, even if tools ran after it", () => {
    const rows = buildRows([
      ev({ type: "agent_text", text: "Only answer." } as never, 1),
      tool(2, "t1", "completed"),
      ev({ type: "turn_end" } as never, 3),
    ]);
    const answer = rows[0]!;
    assert.ok(answer.kind === "agent" && answer.text === "Only answer." && !answer.interim);
  });

  it("keeps notes such as an agent exiting in view", () => {
    const rows = buildRows([ev({ type: "resumed" } as never, 1), ev({ type: "agent_exited", code: 1, signal: null } as never, 2)]);
    assert.deepEqual(rows.map((r) => r.kind), ["note", "note"]);
  });

  it("keeps a subagent's report out of the answer", () => {
    const sub = (text: string, seq: number) =>
      ev(
        {
          type: "agent_update",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text },
            _meta: { kiro: { agentSubtaskId: "a5d0" } },
          },
        } as never,
        seq,
      );
    const rows = buildRows([sub("<result>", 1), sub("9</result>", 2), ev({ type: "agent_text", text: "There are 9." } as never, 3)]);
    assert.deepEqual(
      rows.map((r) => r.kind),
      ["subagent", "agent"],
    );
    assert.equal(rows[0]!.kind === "subagent" && rows[0]!.text, "<result>9</result>");
  });

  it("folds a tool call and all its updates into one row", () => {
    const rows = buildRows([
      tool(1, "a", "pending"),
      ev({ type: "tool_call_update", toolCallId: "a", status: "in_progress", raw: {} } as never, 2),
      ev({ type: "tool_call_update", toolCallId: "a", status: "completed", raw: { title: "git status" } } as never, 3),
      ev({ type: "agent_text", text: "done" } as never, 4),
    ]);
    const toolRow = rows.find((r) => r.kind === "tool");
    assert.ok(toolRow && toolRow.kind === "tool");
    assert.equal(toolRow.status, "completed");
    // A later update carries the real title — the command actually run.
    assert.equal(toolRow.title, "git status");
    assert.equal(toolRow.details.length, 3);
  });

  const run = (from: number, n: number, status = "completed") =>
    Array.from({ length: n }, (_, i) => tool(from + i, `t${from + i}`, status));

  it("folds a long run of tool calls but never across an answer", () => {
    const n = FOLD_AFTER + 1;
    // A finished turn whose last text is "mid": it may be the only answer, so it stays out.
    const rows = buildRows([
      ...run(1, n),
      ev({ type: "agent_text", text: "mid" } as never, 100),
      ...run(101, n),
      ev({ type: "turn_end" } as never, 200),
    ]);
    const groups = rows.filter((r) => r.kind === "work");
    assert.equal(groups.length, 2, "the answer between them must split the groups");
    assert.deepEqual(groups.map((g) => g.kind === "work" && g.tools), [n, n]);
  });

  it("leaves a short run as one line per step, so each keeps its time", () => {
    const rows = buildRows([...run(1, FOLD_AFTER), ev({ type: "agent_text", text: "x" } as never, 100)]);
    assert.equal(rows.filter((r) => r.kind === "work").length, 0);
    assert.equal(rows.filter((r) => r.kind === "tool").length, FOLD_AFTER);
  });

  it("reports a group as active while any tool is unfinished", () => {
    const rows = buildRows([...run(1, FOLD_AFTER), tool(50, "b", "in_progress")]);
    const group = rows.find((r) => r.kind === "work");
    assert.ok(group && group.kind === "work" && group.active);
  });

  it("keeps session-state updates out of the transcript", () => {
    const rows = buildRows([
      ev({ type: "agent_update", update: { sessionUpdate: "usage_update", used: 1, size: 2 } } as never, 1),
      ev({ type: "agent_update", update: { sessionUpdate: "session_info_update", title: "x" } } as never, 2),
      ev({ type: "agent_text", text: "hello" } as never, 3),
    ]);
    assert.deepEqual(rows.map((r) => r.kind), ["agent"]);
  });

  it("upserts a compaction by id and keeps a summary an update does not mention", () => {
    const update = (u: Record<string, unknown>, seq: number) =>
      ev({ type: "agent_update", update: { sessionUpdate: "compaction_update", ...u } } as never, seq);
    const chunk = (text: string, seq: number) =>
      ev({
        type: "agent_update",
        update: { sessionUpdate: "compaction_summary_chunk", compactionId: "c1", content: { type: "text", text } },
      } as never, seq);

    const rows = buildRows([
      update({ compactionId: "c1", status: "in_progress" }, 1),
      chunk("Earlier we ", 2),
      chunk("set up CI.", 3),
      // No `summary` key: omission must leave the chunks alone, not clear them.
      update({ compactionId: "c1", status: "completed" }, 4),
    ]);

    assert.equal(rows.length, 1, "later updates patch the row rather than adding one");
    const row = rows[0]!;
    assert.ok(row.kind === "compaction");
    assert.equal(row.status, "completed");
    assert.equal(row.summary, "Earlier we set up CI.");
    assert.equal(row.seq, 1, "it sits where the compaction began");
  });

  it("clears a compaction summary on an explicit empty one, and keeps an error", () => {
    const rows = buildRows([
      ev({ type: "agent_update", update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "in_progress", summary: [{ text: "draft" }] } } as never, 1),
      ev({ type: "agent_update", update: { sessionUpdate: "compaction_update", compactionId: "c1", status: "failed", summary: [], error: "no" } } as never, 2),
    ]);
    const row = rows[0]!;
    assert.ok(row.kind === "compaction");
    assert.equal(row.summary, "", "`summary: []` clears, unlike omission");
    assert.equal(row.error, "no");
  });

  it("folds an elicitation and its answer into one row", () => {
    const fields = [{ key: "channel", label: "Channel", required: true, type: "text" as const }];
    const rows = buildRows([
      ev({ type: "elicitation_request", requestId: "e1", message: "Which?", fields } as never, 1),
      ev({ type: "elicitation_resolved", requestId: "e1", action: "accept", content: { channel: "beta" } } as never, 2),
    ]);
    assert.equal(rows.length, 1, "the answer must not add a second row");
    const row = rows[0]!;
    assert.ok(row.kind === "elicitation");
    assert.deepEqual(row.answer, { action: "accept", content: { channel: "beta" } });
  });

  it("leaves an unanswered elicitation open, which is what shows the form", () => {
    const rows = buildRows([
      ev({ type: "elicitation_request", requestId: "e1", message: "Which?", fields: [] } as never, 1),
    ]);
    assert.equal(rows[0]!.kind === "elicitation" && rows[0]!.answer, null);
  });
});

describe("toolContent", () => {
  it("extracts diffs and text, ignoring earlier revisions", () => {
    const content = toolContent([
      { content: [{ type: "content", content: { type: "text", text: "old" } }] },
      { content: [{ type: "diff", path: "a.ts", oldText: "x", newText: "y" }] },
    ]);
    assert.equal(content.diffs.length, 1);
    assert.equal(content.diffs[0]!.path, "a.ts");
    assert.equal(content.texts.length, 0, "the latest update with content wins");
  });

  it("finds a command or path for the card subtitle", () => {
    assert.equal(toolSubtitle([{ rawInput: { command: "ls -la" } }]), "ls -la");
    assert.equal(toolSubtitle([{ rawInput: { file_path: "src/a.ts" } }]), "src/a.ts");
    assert.equal(toolSubtitle([{}]), null);
  });
});

describe("latestUsage", () => {
  it("reads Kiro's metadata notification as usage, by percentage", () => {
    const usage = latestUsage([
      ev({ type: "agent_update", update: { sessionUpdate: "usage_update", used: 10, size: 100 } } as never, 1),
      ev(
        {
          type: "agent_update",
          update: {
            sessionUpdate: "_kiro.dev/metadata",
            contextUsagePercentage: 3.2,
            meteringUsage: [{ value: 0.22, unit: "credit" }],
          },
        } as never,
        2,
      ),
    ]);
    assert.deepEqual(usage, { used: 3.2, size: 100, percentOnly: true, credits: 0.22 });
  });

  it("sums Kiro's credits across turns, and keeps them on a mid-turn frame", () => {
    const meta = (extra: Record<string, unknown>, seq: number) =>
      ev({ type: "agent_update", update: { sessionUpdate: "_kiro.dev/metadata", ...extra } } as never, seq);
    const usage = latestUsage([
      meta({ contextUsagePercentage: 1, meteringUsage: [{ value: 0.2, unit: "credit" }] }, 1),
      meta({ contextUsagePercentage: 2, meteringUsage: [{ value: 0.3, unit: "credit" }] }, 2),
      meta({ contextUsagePercentage: 2.5 }, 3),
    ]);
    assert.deepEqual(usage, { used: 2.5, size: 100, percentOnly: true, credits: 0.5 });
  });

  it("reads the most recent usage update from the log", () => {
    const usage = latestUsage([
      ev({ type: "agent_update", update: { sessionUpdate: "usage_update", used: 10, size: 100 } } as never, 1),
      ev({ type: "agent_text", text: "hi" } as never, 2),
      ev({ type: "agent_update", update: { sessionUpdate: "usage_update", used: 30, size: 100, cost: { amount: 0.5, currency: "USD" } } } as never, 3),
    ]);
    assert.equal(usage?.used, 30, "the latest update wins");
    assert.equal(usage?.cost?.currency, "USD");
  });

  it("returns null when the agent has never reported usage", () => {
    assert.equal(latestUsage([ev({ type: "agent_text", text: "hi" } as never, 1)]), null);
  });

  it("ignores a malformed usage update rather than showing nonsense", () => {
    assert.equal(
      latestUsage([ev({ type: "agent_update", update: { sessionUpdate: "usage_update" } } as never, 1)]),
      null,
    );
  });
});

describe("an adopted conversation", () => {
  it("renders the replayed user side as user rows, not as unnamed notes", () => {
    // An adopted history arrives as ACP updates, so what the user said is a
    // `user_message_chunk` rather than one of our `user_message` events.
    const rows = buildRows([
      ev({ type: "agent_update", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "WHAT " } } } as never, 1),
      ev({ type: "agent_update", update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "I ASKED" } } } as never, 2),
      ev({ type: "agent_text", text: "OLD HISTORY" } as never, 3),
    ]);

    assert.deepEqual(rows.map((r) => r.kind), ["user", "agent"]);
    assert.equal(rows[0]!.kind === "user" && rows[0]!.text, "WHAT I ASKED");
  });

  it("shows the seam where the agent's history ends and ours begins", () => {
    const rows = buildRows([
      ev({ type: "agent_text", text: "replayed" } as never, 1),
      ev({ type: "adopted", agentSessionId: "cli-1", providerName: "Mock" } as never, 2),
      ev({ type: "user_message", text: "carry on" } as never, 3),
    ]);

    assert.deepEqual(rows.map((r) => r.kind), ["agent", "adopted", "user"]);
    assert.equal(rows[1]!.kind === "adopted" && rows[1]!.providerName, "Mock");
  });

  it("shows a bare command as a small line, and a command with more as a message", () => {
    const rows = buildRows([
      ev({ type: "user_message", text: "/effort high" } as never, 1),
      ev({ type: "user_message", text: "/effort high\nthen fix the parser" } as never, 2),
      ev({ type: "user_message", text: "/home/me is full" } as never, 3),
      ev({ type: "user_message", text: "/review", attachments: [{ id: "a", mime: "image/png" }] } as never, 4),
    ]);
    assert.deepEqual(rows.map((r) => r.kind), ["command", "user", "user", "user"]);
    assert.equal(rows[0]!.kind === "command" && rows[0]!.text, "/effort high");
  });

  it("hides a quiet command and the agent's answer to it, but not an error", () => {
    const rows = buildRows([
      ev({ type: "user_message", text: "/effort max", quiet: true } as never, 1),
      ev({ type: "turn_start" } as never, 2),
      ev({ type: "agent_text", text: "Effort set to max" } as never, 3),
      ev({ type: "error", error: { code: "RPC_ERROR", message: "nope" } } as never, 4),
      ev({ type: "turn_end", stopReason: "end_turn" } as never, 5),
      ev({ type: "user_message", text: "fix the parser" } as never, 6),
      ev({ type: "agent_text", text: "Fixed" } as never, 7),
    ]);
    assert.deepEqual(rows.map((r) => r.kind), ["error", "user", "agent"]);
  });

  it("keeps the cause on an error row, so the agent's own reason shows", () => {
    const rows = buildRows([
      ev({ type: "error", error: { code: "RPC_ERROR", message: "failed", cause: "RequestError: over limit\n    at x" } } as never, 1),
    ]);
    assert.equal(rows[0]!.kind === "error" && rows[0]!.cause, "RequestError: over limit\n    at x");
  });

  it("keeps a question asked during a quiet turn, so the turn can be finished", () => {
    const rows = buildRows([
      ev({ type: "user_message", text: "/effort max", quiet: true } as never, 1),
      ev({ type: "permission_request", requestId: "p1", title: "Allow?", options: [] } as never, 2),
      ev({ type: "permission_resolved", requestId: "p1", optionId: "yes", outcome: "selected" } as never, 3),
      ev({ type: "elicitation_request", requestId: "e1", message: "Which?", fields: [] } as never, 4),
      ev({ type: "agent_text", text: "Effort set to max" } as never, 5),
      ev({ type: "turn_end", stopReason: "end_turn" } as never, 6),
    ]);
    assert.deepEqual(rows.map((r) => r.kind), ["permission", "elicitation"]);
    assert.equal(rows[0]!.kind === "permission" && rows[0]!.answeredWith, "yes", "and its answer");
  });
});

describe("languageFor", () => {
  it("names a language from the extension", () => {
    assert.equal(languageFor("src/a.TS"), "typescript");
    assert.equal(languageFor("notes.unknown"), "");
  });

  it("returns nothing for an extension that names an Object property", () => {
    // These once returned a function, which crashed the diff view and, with
    // no error boundary, blanked the whole app.
    for (const name of ["x.constructor", "x.__proto__", "x.toString", "x.hasOwnProperty"]) {
      assert.equal(languageFor(name), "", name);
    }
  });
});

describe("the running sheet's clock", () => {
  const at = (type: string, seq: number, ts: number, extra = {}) => ({ seq, ts, type, ...extra }) as unknown as KcEvent;

  it("times each step from the start of its turn, and leaves the gaps between turns untimed", () => {
    const events = [
      at("user_message", 1, 10_000, { text: "go" }),
      at("turn_start", 2, 10_200),
      at("agent_text", 3, 13_000, { text: "ok" }),
      at("turn_end", 4, 35_400, { stopReason: "end_turn" }),
      at("agent_update", 5, 40_000, { update: {} }),
      at("turn_start", 6, 50_000),
      at("agent_text", 7, 51_000, { text: "again" }),
    ];
    const times = turnTimes(events);
    assert.equal(times.get(1), 0);
    assert.equal(times.get(3), 3_000);
    assert.equal(times.get(4), 25_400);
    assert.equal(times.has(5), false);
    assert.equal(times.get(7), 1_000);
    assert.equal(currentTurnStart(events), 50_000);
    assert.equal(currentTurnStart(events.slice(0, 5)), null);
  });

  it("labels as minutes and seconds, adding hours only past one", () => {
    assert.equal(clockLabel(0), "00:00");
    assert.equal(clockLabel(25_900), "00:25");
    assert.equal(clockLabel(61_000), "01:01");
    assert.equal(clockLabel(3_727_000), "1:02:07");
    assert.equal(clockLabel(-5), "00:00");
  });
});

describe("openAskKeys", () => {
  it("gives one key per open question, so a second question is news, and drops answered ones", () => {
    const rows = buildRows([
      ev({ type: "user_message", text: "/effort max", quiet: true } as never, 1),
      ev({ type: "permission_request", requestId: "p1", title: "Allow?", options: [] } as never, 2),
      ev({ type: "permission_request", requestId: "p2", title: "And this?", options: [] } as never, 3),
      ev({ type: "permission_resolved", requestId: "p1", optionId: "yes", outcome: "selected" } as never, 4),
    ]);
    assert.equal(openAskKeys("draft-1", rows), "draft-1:p2", "a quiet opening's question in a draft counts");
  });
});
