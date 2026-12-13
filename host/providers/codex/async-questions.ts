// Codex's non-blocking questions are completed AgentMessage items, not approval
// overlays. Their replies use the same envelope the TUI writes to its thread.
import type { Ask, AskAnswer, Question } from "../types.ts";

type Rec = Record<string, any>;
export type Reply = { answer: string; question: string; questionItemId: string };
export function questionReplies(text: string): Reply[] {
  const m = /^\s*<send_user_message_question_reply>\s*([\s\S]*?)\s*<\/send_user_message_question_reply>\s*$/.exec(text);
  if (!m) return [];
  try {
    const rows = JSON.parse(m[1]!);
    return Array.isArray(rows) ? rows.filter((r: any) => typeof r?.answer === "string" && typeof r?.question === "string" && typeof r?.questionItemId === "string") : [];
  } catch { return []; }
}

export class AsyncQuestions {
  private pending = new Map<string, Question[]>();
  private seen = new Set<string>();
  feed(r: unknown): string[] {
    const p = (r as Rec)?.payload;
    if ((r as Rec)?.type !== "event_msg" || p?.type !== "item_completed") return [];
    const item = p.item;
    if (item?.type === "AgentMessage" && item.delivery === "async" && typeof item.id === "string" && Array.isArray(item.questions)) {
      const questions: Question[] = item.questions.flatMap((q: any, i: number) => typeof q?.title !== "string" ? [] : [{
        id: JSON.stringify(["request_user_input_async", item.id, i]), question: q.title,
        options: (Array.isArray(q.options) ? q.options : []).filter((x: unknown) => typeof x === "string").map((label: string) => ({ label })),
        multiSelect: false, allowOther: true,
      }]);
      if (!questions.length) return [];
      const id = `tv-async-${item.id}`;
      if (this.seen.has(id)) return [];
      this.seen.add(id);
      this.pending.set(id, questions);
      return [id];
    }
    if (item?.type !== "UserMessage") return [];
    const text = (Array.isArray(item.content) ? item.content : []).map((c: any) => typeof c?.text === "string" ? c.text : "").join("\n");
    const replies = questionReplies(text);
    // Sending a regular message in Codex drops any previously queued async questions.
    if (!replies.length) {
      if (!this.pending.size) return [];
      const cleared = [...this.pending.keys()];
      this.pending.clear();
      return cleared;
    }
    const answered = new Set(replies.map(r => r.questionItemId));
    const changed: string[] = [];
    for (const [id, qs] of this.pending) {
      const left = qs.filter(q => !answered.has(q.id));
      if (left.length === qs.length) continue;
      if (left.length) this.pending.set(id, left); else this.pending.delete(id);
      changed.push(id);
    }
    return changed;
  }
  ids(): string[] { return [...this.pending.keys()]; }
  ask(id: string): Ask | null {
    const questions = this.pending.get(id);
    return questions ? { id, kind: "questions", title: questions.length === 1 ? "Codex has a question" : "Codex has some questions", questions, nonBlocking: true } : null;
  }
  dismiss(id: string): void { this.pending.delete(id); }
  reply(id: string, a: AskAnswer): string {
    const qs = this.pending.get(id);
    if (!qs || !("answers" in a)) throw new Error("That question is no longer open.");
    const replies = qs.map(q => {
      const answer = a.answers[q.id];
      if (typeof answer !== "string") throw new Error(`Answer the question: ${q.question}`);
      return { answer, question: q.question, questionItemId: q.id };
    });
    return `<send_user_message_question_reply>\n${JSON.stringify(replies)}\n</send_user_message_question_reply>`;
  }
}
