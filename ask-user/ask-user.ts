/**
 * ask-user — an ask_user tool for single or batched decision questions,
 * supporting single-select, multi-select, freeform answers, and back-navigation
 * across questions.
 *
 * Loaded from the root Pi package manifest with no build step; jiti loads
 * TypeScript directly. The only runtime import is pi-tui's `SelectList`/`Text`
 * for the TUI checklist; every other import is type-only and disappears at load time.
 *
 * Why it exists: without it the model's questions arrive as free-form prose in
 * a different shape every session, and the user answers by typing
 * "第一个…第二个…" by hand. One tool with a fixed schema makes the
 * question format stable, and Pi's select/input/editor dialogs turn each
 * answer into arrow keys + Enter across both TUI and RPC modes.
 *
 * Surface: one ask_user tool taking `questions`, each with `question`, a
 * required `options [{label, description?}]` list of at least two entries, and
 * optional `multiple: boolean`. Built-in dialogs, plus one custom checklist:
 * - Single-select question: `ctx.ui.select` with an always-appended
 *   "Other (type your answer)" row (TUI: multiline editor, elsewhere: input).
 * - Multi-select question (`multiple: true`): a checklist toggling `[✓]` / `[ ]`
 *   per option, merging custom `Other` text into it, and confirming with
 *   `✓ Done (N selected)`. TUI renders it as one `ctx.ui.custom` component so
 *   the highlight stays where the user put it; other modes loop `ctx.ui.select`.
 * - Multi-question flow (`questions.length > 1`): step 2..N includes a
 *   "← Back to previous question" row so the user can return and revise
 *   earlier answers before finishing.
 * - Dismiss (Esc): keeps the answers already given and reports only the rest as
 *   dismissed, so a half-finished batch survives; no UI (print/JSON mode) is an
 *   explicit error.
 * - Subagent child session (`PI_SUBAGENT_CHILD=1`): the tool is not registered
 *   at all, and reaching execute anyway is an explicit error — its dialogs have
 *   no one to answer them (see `isSubagentChild`).
 *
 * Every dialog runs with the animated working spinner hidden (see
 * `withoutWorkingSpinner`): a dialog can sit unanswered for an hour, and Pi's
 * spinner re-renders the entire alt-screen frame 12.5 times a second while it
 * does. Known limits of that fix are documented on the helper.
 */

import { SelectList, Text } from "@earendil-works/pi-tui";
import type { AgentToolResult, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";

const OTHER_LABEL = "Other (type your answer)";
const BACK_LABEL = "← Back to previous question";

export interface AskUserOption {
  label: string;
  description?: string;
}

export interface AskUserQuestion {
  question: string;
  options: AskUserOption[];
  multiple?: boolean;
}

export interface AskUserParams {
  questions: AskUserQuestion[];
}

export interface AskUserToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

interface NormalizedQuestion {
  question: string;
  options: AskUserOption[];
  multiple: boolean;
}

interface QuestionState {
  answers: string[];
  pickedLabels: Set<string>;
  customText?: string;
  customChecked: boolean;
}

// Hand-written plain JSON Schema (no TypeBox Kind symbols): the artifact must
// stay zero-runtime-import, and Pi's validator has a dedicated plain-schema
// path. Same pattern as subagent's tool parameters.
const askUserParameters = {
  type: "object",
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      description:
        "Decision or clarification questions. Pass 1 item for a single question, or several to batch independent decisions in one call.",
      items: {
        type: "object",
        properties: {
          question: {
            type: "string",
            description: "The complete question text shown to the user.",
          },
          options: {
            type: "array",
            minItems: 2,
            maxItems: 8,
            description:
              "2-8 concrete answer choices, each {label, description?}. Labels are 1-5 words; description is one line explaining the consequence.",
            items: {
              type: "object",
              properties: {
                label: {
                  type: "string",
                  description: "Unique answer text (1-5 words), e.g. 'Use vitest (Recommended)'. Do not use generated Other/Back/Done row labels.",
                },
                description: {
                  type: "string",
                  description: "One-line explanation of this choice.",
                },
              },
              required: ["label"],
            },
          },
          multiple: {
            type: "boolean",
            description:
              "Set true when the user can select more than one option for this question (multi-select).",
          },
        },
        required: ["question", "options"],
      },
    },
  },
  required: ["questions"],
} as const;

/**
 * True inside a subagent child session: child launchers start `pi` with
 * `PI_SUBAGENT_CHILD=1`. A child is headless but not "no UI" — `pi --mode rpc`
 * binds a dialog-capable UI context, so `ctx.hasUI` is true and a dialog is an
 * `extension_ui_request` only the launching host can answer; see
 * `docs/agents/host-api.md` § "Headless child sessions". Keying on the env var
 * rather than `ctx.mode` keeps the tool working in RPC sessions that do answer
 * dialogs.
 */
function isSubagentChild(): boolean {
  return process.env.PI_SUBAGENT_CHILD === "1";
}

function errorResult(text: string): AskUserToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

/** Fixed dismiss text: the model should fall back to prose, not re-ask. */
const DISMISSED =
  "User dismissed the question without answering. Do not immediately re-ask; continue in plain prose or drop the question.";

function normalizeOptions(raw?: AskUserOption[]): AskUserOption[] {
  return (raw ?? [])
    .map((option) => ({
      label: (option?.label ?? "").trim(),
      description: option?.description?.trim() || undefined,
    }))
    .filter((option) => option.label);
}

function optionIdentityError(questions: NormalizedQuestion[]): string | undefined {
  for (const [qIdx, q] of questions.entries()) {
    const seen = new Set<string>();
    for (const opt of q.options) {
      const strip = (s: string) => s.replace(/^\[[ ✓]\]\s*/, "").trim();
      const row = opt.description ? `${opt.label} — ${opt.description}` : opt.label;
      const keys = [strip(opt.label), strip(row)];
      if (keys.some((k) => k === OTHER_LABEL || k === BACK_LABEL || /^✓ Done \(\d+ selected\)$/.test(k) || (q.multiple && k.startsWith("Other: ")))) {
        return `ask_user question ${qIdx + 1}: option ${JSON.stringify(opt.label)} conflicts with a generated Other/Back/Done row. Rename its label.`;
      }
      if (keys.some((k) => seen.has(k))) {
        return `ask_user question ${qIdx + 1}: duplicate option label ${JSON.stringify(opt.label)}. Use unique labels.`;
      }
      for (const k of keys) seen.add(k);
    }
  }
  return undefined;
}

/** Keys the schema declares at each level; a parameter outside them is refused rather than dropped. */
const DECLARED_KEYS = {
  call: ["questions"],
  question: ["question", "options", "multiple"],
  option: ["label", "description"],
} as const;

function unknownKeyError(value: unknown, declared: readonly string[], where: string): string | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const unknown = Object.keys(value).filter((key) => !declared.includes(key));
  if (unknown.length === 0) return undefined;
  return `${where} has unknown parameter${unknown.length > 1 ? "s" : ""} ${unknown.join(", ")}. Valid: ${declared.join(", ")}.`;
}

/** The first parameter the schema does not declare, at any level. Shapes are left to the checks that own them. */
function unknownParameterError(params: unknown): string | undefined {
  const call = unknownKeyError(params, DECLARED_KEYS.call, "ask_user");
  if (call) return call;
  const questions = (params as AskUserParams | undefined)?.questions;
  if (!Array.isArray(questions)) return undefined;
  for (const [qIndex, question] of questions.entries()) {
    const q = unknownKeyError(question, DECLARED_KEYS.question, `ask_user question ${qIndex + 1}`);
    if (q) return q;
    const options = (question as AskUserQuestion | undefined)?.options;
    if (!Array.isArray(options)) continue;
    for (const [oIndex, option] of options.entries()) {
      const o = unknownKeyError(option, DECLARED_KEYS.option, `ask_user question ${qIndex + 1} option ${oIndex + 1}`);
      if (o) return o;
    }
  }
  return undefined;
}

function normalizeQuestions(
  params: AskUserParams,
): { questions: NormalizedQuestion[] } | { error: string } {
  // The schema cannot say `additionalProperties: false` (strict sampling rejects it), so the refusal lives here.
  const unknown = unknownParameterError(params);
  if (unknown) return { error: unknown };
  const raw = params?.questions;
  if (!Array.isArray(raw) || raw.length === 0) {
    return { error: "ask_user requires a non-empty 'questions' array." };
  }
  const normalized: NormalizedQuestion[] = [];
  for (const [index, item] of raw.entries()) {
    const question = (item?.question ?? "").trim();
    if (!question) {
      return { error: "ask_user requires a non-empty 'question' for every item." };
    }
    const options = normalizeOptions(item?.options);
    if (options.length < 2 || options.length > 8) {
      return {
        error: `ask_user question ${index + 1} needs 2-8 options (got ${options.length}); the user can always type their own answer in the "${OTHER_LABEL}" row.`,
      };
    }
    normalized.push({ question, options, multiple: Boolean(item?.multiple) });
  }
  return { questions: normalized };
}

/**
 * Run one dialog with the animated working spinner hidden.
 *
 * The spinner (pi-tui Loader) re-renders the whole alt-screen frame every 80ms for as long as
 * the dialog is open. A user can leave an ask_user dialog unanswered for an hour, and 12.5
 * full-transcript frames per second for that long is what wedges Windows Terminal. Nothing on
 * screen changes while we wait for the answer, so the frames are pure cost.
 *
 * Known limits, not fixed here:
 * - Only ask_user dialogs are wrapped. Other extension dialogs (Pi's /model picker,
 *   confirmations, login prompts) still spin while they wait.
 * - The restore re-enables Pi's default. `setWorkingVisible` has no getter, so an extension
 *   that globally hides the spinner would be overridden when this dialog closes (none does
 *   today in this repo); the real fix is upstream: pause the indicator while a dialog is
 *   pushed onto the extension-dialog stack.
 * - The terminal-side root cause is out of our boundary. If Windows Terminal still hangs,
 *   the next step is a newer Windows Terminal / WezTerm, not more patches here.
 */
async function withoutWorkingSpinner<T>(
  ctx: ExtensionContext,
  run: () => Promise<T>,
): Promise<T> {
  // print/JSON/RPC modes have no working indicator to stop.
  if (ctx.mode !== "tui") return run();
  ctx.ui.setWorkingVisible(false);
  try {
    return await run();
  } finally {
    // Cancelled, Esc, thrown dialog: the spinner still comes back.
    ctx.ui.setWorkingVisible(true);
  }
}

/** Show one option list, spinner hidden while it waits for a pick. */
function selectDialog(
  ctx: ExtensionContext,
  title: string,
  rows: string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return withoutWorkingSpinner(ctx, () => ctx.ui.select(title, rows, { signal }));
}

/** Collect a freeform answer: multiline editor in TUI, input dialog elsewhere.
 * `undefined` means the user cancelled (Esc); `""` means they submitted an empty
 * field, which is recorded as Unanswered rather than treated as a cancel. */
async function collectFreeform(
  question: string,
  ctx: ExtensionContext,
  prefill?: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const text = await withoutWorkingSpinner(ctx, () =>
    ctx.mode === "tui"
      ? prefill !== undefined
        ? ctx.ui.editor(question, prefill)
        : ctx.ui.editor(question)
      : ctx.ui.input(question, "Type your answer", { signal }),
  );
  return signal?.aborted || text === undefined ? undefined : text.trim();
}

// ── Multi-select ──────────────────────────────────────────────────────
// A checklist the user toggles in place. Enter always means "activate the
// highlighted row" and never "submit everything I have so far": a dialog where
// Enter submitted the whole set had users trained by the other dialogs answer
// a whole question by accident (reported as "选择也是回车,提交也是回车").
// Submission is the explicit `✓ Done (N selected)` row instead.
//
// TUI gets one custom component that owns its highlight, so toggling a row
// leaves the cursor where the user put it. A loop of `ctx.ui.select` dialogs
// cannot do that: the host builds a fresh selector per call and always starts
// it on the first row, so every toggle threw the cursor back to the top. Modes
// without custom UI (RPC, print) keep the selector loop.
type MultiOutcome =
  | { kind: "submit"; values: string[] }
  | { kind: "back" };

const CHECKLIST_MAX_VISIBLE = 10;
const CHECKLIST_HINT = "↑↓ move · enter toggles a row · ✓ Done submits · esc cancel";

/** What a checklist dialog reports when the user leaves it. */
type ChecklistOutcome = MultiOutcome | { kind: "other" };

/** What an activated row asks for: repaint in place, or leave with an outcome. */
type ChecklistAction = { kind: "stay" } | ChecklistOutcome;

/**
 * One rendered checklist, shared by both dialog styles. It owns the rows in
 * display order and the highlight, so a dialog reopened after the Other editor
 * starts on the row the user left.
 */
interface Checklist {
  rows(): string[];
  /** The row the highlight sits on. */
  readonly index: number;
  /** Apply an activated row; `undefined` dismisses the whole dialog. */
  activate(row: string): ChecklistAction | undefined;
}

function createChecklist(
  options: AskUserOption[],
  state: QuestionState,
  allowBack: boolean,
): Checklist {
  let index = 0;
  const customOn = (): boolean => state.customChecked && Boolean(state.customText);
  const otherRow = (): string =>
    state.customText
      ? `${customOn() ? "[✓]" : "[ ]"} Other: ${state.customText}`
      : `[ ] ${OTHER_LABEL}`;
  // Always offer Done, including 0 selected: submitting nothing is a valid
  // answer ("Unanswered").
  const doneRow = (): string => {
    // A custom answer equal to a picked label is that option, not a second answer.
    const customCounts = customOn() && !!state.customText && !state.pickedLabels.has(state.customText);
    return `✓ Done (${state.pickedLabels.size + (customCounts ? 1 : 0)} selected)`;
  };
  const rows = (): string[] => {
    const rendered = options.map((option) => {
      const text = option.description ? `${option.label} — ${option.description}` : option.label;
      return `${state.pickedLabels.has(option.label) ? "[✓]" : "[ ]"} ${text}`;
    });
    rendered.push(otherRow(), doneRow());
    if (allowBack) rendered.push(BACK_LABEL);
    return rendered;
  };

  return {
    rows,
    get index() {
      return index;
    },
    activate(row) {
      const at = rows().indexOf(row);
      if (at < 0) return undefined;
      index = at;
      if (allowBack && row === BACK_LABEL) return { kind: "back" };
      if (row === doneRow()) {
        return {
          kind: "submit",
          values: multiSelectValues(options, state.pickedLabels, state.customText, customOn()),
        };
      }
      if (row === otherRow()) {
        // A saved Other answer is unchecked in place; editing the text needs
        // the host editor, so the dialog closes for that round trip.
        if (customOn()) {
          state.customChecked = false;
          return { kind: "stay" };
        }
        return { kind: "other" };
      }
      const option = at < options.length ? options[at] : undefined;
      if (!option) return undefined;
      if (state.pickedLabels.has(option.label)) state.pickedLabels.delete(option.label);
      else state.pickedLabels.add(option.label);
      return { kind: "stay" };
    },
  };
}

/**
 * The whole TUI checklist in one dialog. Enter on an option toggles it in place
 * and repaints; Enter on Done submits; Esc dismisses. Only the Other row leaves
 * the dialog, because the freeform answer is a host editor.
 */
function tuiChecklist(
  ctx: ExtensionContext,
  title: string,
  checklist: Checklist,
  signal?: AbortSignal,
): Promise<ChecklistOutcome | undefined> {
  // The host reports a dialog's blocking status from its first title line.
  const [firstLine = title] = title.split(/\r?\n/, 1);
  return withoutWorkingSpinner(ctx, () =>
    ctx.ui.custom<ChecklistOutcome | undefined>((tui, theme, _keybindings, done) => {
      // Built from the injected theme: pi-coding-agent's getSelectListTheme()
      // reads a module-level theme singleton that a second physical copy of the
      // package would never initialise.
      const listTheme = {
        selectedPrefix: (text: string) => theme.fg("accent", text),
        selectedText: (text: string) => theme.fg("accent", text),
        description: (text: string) => theme.fg("muted", text),
        scrollInfo: (text: string) => theme.fg("muted", text),
        noMatch: (text: string) => theme.fg("muted", text),
      };
      let list: SelectList | undefined;

      const activate = (row: string): void => {
        const action = checklist.activate(row);
        if (!action) return done(undefined);
        if (action.kind !== "stay") return done(action);
        repaint();
      };

      const build = (): void => {
        const rows = checklist.rows();
        const next = new SelectList(
          rows.map((row) => ({ value: row, label: row })),
          Math.min(rows.length, CHECKLIST_MAX_VISIBLE),
          listTheme,
        );
        next.setSelectedIndex(checklist.index);
        next.onSelect = (item) => activate(item.value);
        next.onCancel = () => done(undefined);
        list = next;
      };
      const repaint = (): void => {
        build();
        tui.requestRender();
      };
      build();

      const header = new Text(theme.fg("accent", title), 1, 0);
      const hint = new Text(theme.fg("muted", CHECKLIST_HINT), 1, 0);
      const onAbort = () => done(undefined);
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) done(undefined);

      return {
        render: (width) => [
          ...header.render(width),
          ...(list ? list.render(width) : []),
          ...hint.render(width),
        ],
        handleInput: (data) => {
          list?.handleInput(data);
          tui.requestRender();
        },
        // No mouse handling: pi-tui re-bases a child's `y` per rendered line,
        // so an event relative to this wrapper would toggle a row other than
        // the one clicked. The host's own selector is keyboard-only too.
        invalidate: () => {
          list?.invalidate();
          header.invalidate();
          hint.invalidate();
        },
        dispose: () => signal?.removeEventListener("abort", onAbort),
      };
    },
    // The host's own selector reports the dialog as blocked on the user's
    // answer; a custom component only does that when asked.
    { blocked: { kind: "question", message: firstLine } },
  ));
}

function multiSelectValues(
  options: AskUserOption[],
  picked: Set<string>,
  customText: string | undefined,
  customChecked: boolean,
): string[] {
  const values = options.map((option) => option.label).filter((label) => picked.has(label));
  if (customChecked && customText) values.push(customText);
  return values;
}

/** One checklist round as a `ctx.ui.select` dialog, for modes with no custom UI. */
async function selectChecklist(
  ctx: ExtensionContext,
  title: string,
  checklist: Checklist,
  signal?: AbortSignal,
): Promise<ChecklistAction | undefined> {
  const row = await selectDialog(ctx, title, checklist.rows(), signal);
  return row === undefined ? undefined : checklist.activate(row);
}

/**
 * The Other round trip shared by both dialog styles: the checklist closes so
 * the host editor can take the text. `false` means the abort signal ended the
 * whole dialog; otherwise the caller reopens the checklist on the same row.
 */
async function collectOtherText(
  ctx: ExtensionContext,
  title: string,
  state: QuestionState,
  signal?: AbortSignal,
): Promise<boolean> {
  const text = await collectFreeform(title, ctx, state.customText, signal);
  if (text === undefined) return !signal?.aborted;
  state.customText = text || undefined;
  state.customChecked = Boolean(text);
  return true;
}

async function multiSelectDialog(
  ctx: ExtensionContext,
  title: string,
  options: AskUserOption[],
  state: QuestionState,
  allowBack: boolean,
  signal?: AbortSignal,
): Promise<MultiOutcome | undefined> {
  // Keep drafts on the question itself so Back preserves picks and Other text.
  const checklist = createChecklist(options, state, allowBack);
  // Modes without custom UI (RPC, print) cannot repaint a dialog in place, so
  // they keep the selector loop: one `ctx.ui.select` per rendered checklist.
  const show = (): Promise<ChecklistAction | undefined> =>
    ctx.mode === "tui"
      ? tuiChecklist(ctx, title, checklist, signal)
      : selectChecklist(ctx, title, checklist, signal);

  while (true) {
    const action = await show();
    if (!action) return undefined;
    if (action.kind === "stay") continue;
    if (action.kind === "other") {
      if (!(await collectOtherText(ctx, title, state, signal))) return undefined;
      continue;
    }
    return action;
  }
}

/**
 * `answered` holds the indices that got a dialog result; the rest were dismissed. It is not the
 * cursor: going back to an earlier question and dismissing there keeps the answers given after it.
 */
function formatAnswers(
  questions: NormalizedQuestion[],
  states: QuestionState[],
  answered: ReadonlySet<number>,
): string {
  if (answered.size === 0) return DISMISSED;
  const formatted = [...answered]
    .sort((left, right) => left - right)
    .map((index) => {
      const answers = states[index]?.answers ?? [];
      return `"${questions[index]?.question}"="${answers.length ? answers.join(", ") : "Unanswered"}"`;
    })
    .join(", ");
  const status =
    answered.size === questions.length
      ? "You can now continue with the user's answers in mind."
      : "The user dismissed the remaining questions without answering.";
  return `User has answered your questions: ${formatted}. ${status}`;
}

function formatQuestionTitle(
  q: NormalizedQuestion,
  index: number,
  total: number,
  state: QuestionState,
): string {
  const base = total > 1 ? `[${index + 1}/${total}] ${q.question}` : q.question;
  if (q.multiple) {
    return `${base} (select all that apply)`;
  }
  if (total > 1 && state.answers.length > 0) {
    return `${base} (current: ${state.answers.join(", ")})`;
  }
  return base;
}

/**
 * Core execution, exported for tests. Assumes dialog-capable ctx fakes.
 */
export async function askUserExecute(
  params: AskUserParams,
  ctx: ExtensionContext,
  signal?: AbortSignal,
): Promise<AskUserToolResult> {
  if (isSubagentChild()) {
    return errorResult(
      "ask_user is not available inside a subagent child session: nobody can answer its dialogs there. Ask the question directly in your reply text instead.",
    );
  }
  const normalized = normalizeQuestions(params);
  if ("error" in normalized) {
    return errorResult(normalized.error);
  }
  const identityError = optionIdentityError(normalized.questions);
  if (identityError) return errorResult(identityError);
  if (!ctx.hasUI) {
    return errorResult(
      "No interactive UI is available in this mode. Ask the question directly in your reply text instead of calling ask_user.",
    );
  }

  const { questions } = normalized;
  const states: QuestionState[] = questions.map(() => ({
    answers: [],
    pickedLabels: new Set<string>(),
    customText: undefined,
    customChecked: false,
  }));

  let index = 0;
  const answered = new Set<number>();
  while (index < questions.length) {
    const q = questions[index]!;
    const state = states[index]!;
    const title = formatQuestionTitle(q, index, questions.length, state);

    // 1. Multi-select question: toggle the whole set, then submit once.
    if (q.multiple) {
      const outcome = await multiSelectDialog(
        ctx,
        title,
        q.options,
        state,
        index > 0,
        signal,
      );
      if (!outcome) break;
      if (outcome.kind === "back") {
        index -= 1;
        continue;
      }
      const labels = new Set(q.options.map((option) => option.label));
      const custom = state.customText && outcome.values.includes(state.customText) ? state.customText : undefined;
      // A custom answer that happens to equal an option label is the option, not
      // a second answer; otherwise a back-then-resubmit would duplicate it.
      const customIsOption = custom !== undefined && labels.has(custom);
      state.pickedLabels = new Set(outcome.values.filter((value) => labels.has(value)));
      state.customChecked = Boolean(custom && !customIsOption);
      state.answers = [...new Set(outcome.values)];
      answered.add(index);
      index += 1;
      continue;
    }

    // 2. Single-select question
    const optionRows = q.options.map((option) =>
      option.description ? `${option.label} — ${option.description}` : option.label,
    );
    const rows = [...optionRows, OTHER_LABEL, ...(index > 0 ? [BACK_LABEL] : [])];

    const selected = await selectDialog(ctx, title, rows, signal);
    if (selected === undefined) break;
    if (index > 0 && selected === BACK_LABEL) {
      index -= 1;
      continue;
    }
    if (selected === OTHER_LABEL) {
      const text = await collectFreeform(title, ctx, state.customText, signal);
      if (text === undefined) {
        if (signal?.aborted) break;
        continue;
      }
      state.customText = text || undefined;
      state.answers = text ? [text] : [];
      answered.add(index);
      index += 1;
      continue;
    }

    const optIndex = optionRows.findIndex(
      (row, idx) => row === selected || q.options[idx]?.label === selected,
    );
    const label = (optIndex >= 0 ? q.options[optIndex]?.label : undefined) ?? selected;
    state.answers = [label];
    answered.add(index);
    index += 1;
  }

  return {
    content: [{ type: "text", text: formatAnswers(questions, states, answered) }],
  };
}

export default function askUserExtension(pi: ExtensionAPI): void {
  // Never exposed to a subagent child: nobody can answer its dialogs there (see
  // `isSubagentChild`), so offering the tool would only invite a call that can
  // never complete.
  if (isSubagentChild()) return;
  pi.registerTool({
    name: "ask_user",
    label: "Ask user",
    description:
      "Ask the user structured questions, each with options; the user can also type their own answer. Use it for genuine preference calls the user must make, and pass several independent questions in one call instead of asking them one at a time. Each question carries at least two concrete options, the recommended one first, and each option's description says in one line what choosing it means. Do not use it for what the repository or the request already settles, and do not use it to confirm a decision the user has already made.",
    parameters: askUserParameters as unknown as TSchema,
    // Same declaration as Pi's built-in read/bash/edit/write tools. With strict
    // JSON-schema sampling the provider itself constrains the argument text to a
    // valid object, so the whole class of "Invalid arguments: ... after JSON"
    // failures (trailing text, doubled closing braces, duplicated deltas from a
    // proxy) becomes unrepresentable instead of arriving as a broken tool call.
    // `prefer` falls back to plain non-strict declarations when the provider
    // cannot do strict mode, so no provider loses the tool.
    executionMode: "sequential",
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    async execute(
      _toolCallId: string,
      params: unknown,
      signal: AbortSignal,
      _onUpdate: (update: unknown) => void,
      ctx: ExtensionContext,
    ): Promise<AgentToolResult<unknown>> {
      const result = await askUserExecute(params as AskUserParams, ctx, signal);
      return { ...result, details: undefined };
    },
  });
}
