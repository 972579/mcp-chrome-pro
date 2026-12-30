/** Explains why elements look the way they do, and lets scripts try out other styles. */
import type {
  CollectedRule,
  LayoutInfo,
  PreviewResult,
  VerifyResult,
  WantedStyle,
} from '@mcp-chrome-pro/engine';
import { rulesText } from '@mcp-chrome-pro/engine/css-rules';
import type { Decision, Declaration } from './cascade';
import { keepAttached } from './debugger';
import { callEngine, runEngine, type OperationContext } from './engine-client';
import { messageOf, ToolError } from './errors';
import { explainMarked, type Explanation } from './explain';
import { waiting } from './steps';

/** Most lines about styles in one result. */
const MAX_LINES = 60;
/** Most variables whose origin is given with a result. */
const MAX_VARIABLES = 10;
/** Most mistakes in the page's styles that are listed. */
const MAX_MISTAKES = 5;

/** Leave out what is too much for one result. */
function limited(lines: string[], advice: string, most = MAX_LINES): string[] {
  const more = lines.length - most;
  return more > 0 ? [...lines.slice(0, most), `… ${more} more${advice}`] : lines;
}

/** Values that mean the same however they are computed. */
const PLAIN_VALUE =
  /^(?:-?[\d.]+px|none|block|flex|grid|absolute|relative|fixed|sticky|hidden|nowrap|bold)$/;
const SIZE = /^(?:min-|max-)?(?:width|height|inline-size|block-size)$/;

/**
 * Note that an element does not have the value that was declared for it.
 * @param property Longhand.
 * @param declared Value as written.
 * @param computed Value it has.
 */
function mismatch(property: string, declared: string, computed: string): string {
  const plain = declared.replace(/\s*!important$/i, '');
  if (!PLAIN_VALUE.test(plain) || plain === computed || (plain === 'bold' && computed === '700'))
    return '';
  return SIZE.test(property)
    ? '; the layout gives it another size'
    : '; not certain, an animation, a transition or a zoom may decide';
}

/** Says where a declaration is written. */
type PlaceOf = (declaration: Declaration) => string;

/**
 * Write a declaration with its rule and its place.
 * @param declaration The declaration.
 * @param place Says where it is written.
 */
export function ruleText(declaration: Declaration, place: PlaceOf): string {
  const { selector, name, value, conditions, layer } = declaration;
  const around = [...conditions, ...(layer ? [`@layer ${layer}`] : [])];
  const where = place(declaration);
  return `${selector} { ${name}: ${value} }${where ? ` (${where})` : ''}${around.length ? ` in ${around.join(' ')}` : ''}`;
}

/**
 * Put decisions into words. Longhands that one declaration sets together share a line.
 * @param decisions Decisions by longhand.
 * @param computed Computed values.
 * @param place Says where a declaration is written.
 * @param inactive Why properties do nothing in this layout, by name.
 */
export function describeDecisions(
  decisions: Map<string, Decision>,
  computed: Map<string, string>,
  place: PlaceOf,
  inactive: Record<string, string> = {},
): string[] {
  const groups = new Map<string, { names: string[]; decision: Decision }>();
  for (const [name, decision] of decisions) {
    const { winner, losers } = decision;
    const key = JSON.stringify([winner ?? name, losers, decision.inheritedFrom]);
    const group = groups.get(key);
    if (group) group.names.push(name);
    else groups.set(key, { names: [name], decision });
  }
  return [...groups.values()].map(({ names, decision }) => {
    const { winner, losers, inheritedFrom } = decision;
    const values = [...new Set(names.map((name) => computed.get(name) ?? ''))];
    const label = names.length > 1 && winner && names.length === winner.covers ? winner.name : '';
    // Shorthands such as `border` also set things that nobody asked about.
    const head =
      label && values.length > 4 ? label : `${label || names.join(', ')}: ${values.join(' ')}`;
    if (!winner) return `${head} ← nothing on the page sets it`;
    const from =
      inheritedFrom === undefined
        ? ''
        : `inherited from ${inheritedFrom === 1 ? 'the parent' : `${inheritedFrom} levels up`}, `;
    const isDefault = winner.origin === 'user-agent';
    const by = isDefault ? "the browser's default" : ruleText(winner, place);
    const differs = names.length === 1 ? mismatch(names[0], winner.value, values[0]) : '';
    const over = losers.length
      ? `; overrides ${losers.map((loser) => ruleText(loser, place)).join(', ')}`
      : '';
    const why = inactive[winner.name] ?? (names.length === 1 ? inactive[names[0]] : undefined);
    const idle = why && !isDefault && from === '' ? `; it has no effect: ${why}` : '';
    return `${head} ← ${from}${by}${differs}${over}${idle}`;
  });
}

/** Names of the custom properties that a value uses. */
const variablesIn = (value: string) =>
  [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]);

/** Writes `marginTop` as `margin-top`; custom properties stay. */
export const kebab = (name: string) =>
  name.startsWith('--') ? name : name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);

/** What a script can ask about the styles of an element. */
export interface InspectOptions {
  /** Properties of interest; without them, all that the page sets. */
  props?: string[] | string;
  /** Part of the element, for example `::before`. */
  pseudo?: string;
  /** States to look at although the element is not in them, for example `hover`. */
  state?: string[] | string;
  strict?: boolean;
}

/** States that can be pretended. */
const STATES = /^(?:hover|active|focus|focus-visible|focus-within|visited|target)$/;

/**
 * Explain size, layout and styles of an element.
 * @param ctx Tab, timeout and abort signal.
 * @param selector Playwright selector or ref.
 * @param options What to explain.
 * @returns What the element is, its box, its place in the layout, and for each property which rule
 *   decides, where that is written, and what it overrides. `variables` says where the custom
 *   properties in these rules come from, `mistakes` lists what the browser does not understand.
 */
export async function inspect(
  ctx: OperationContext,
  selector: string,
  options: InspectOptions = {},
): Promise<
  Omit<LayoutInfo, 'inactive'> & {
    file?: string;
    styles: string[];
    variables?: string[];
    mistakes?: string[];
  }
> {
  const { strict } = options;
  const pseudo = options.pseudo && `::${options.pseudo.replace(/^:+/, '')}`;
  const states = [options.state ?? []].flat().map((state) => state.replace(/^:/, ''));
  const unknown = states.find((state) => !STATES.test(state));
  if (unknown !== undefined)
    throw new ToolError(
      `inspect does not know the state "${unknown}". Use hover, active, focus, focus-visible, focus-within, visited or target.`,
    );
  const token = crypto.randomUUID();
  // Looked up once: the selector may lead to another element a moment later.
  const { value, target } = await runEngine<LayoutInfo, 'layout'>(
    ctx,
    'layout',
    { selector, token, strict },
    `inspect "${selector}"`,
  );
  const { inactive, ...layout } = value;
  const props = options.props === undefined ? undefined : [options.props].flat().map(kebab);
  // The styles of a state would be on their way for as long as a transition takes.
  const hold = (on: boolean) =>
    states.length
      ? callEngine(ctx.tabId, target.frameId, 'still', { on }).catch(() => undefined)
      : undefined;
  await hold(true);
  try {
    return await explainMarked(ctx, target.frameId, token, async (explainer) => {
      const [explanation, file] = [
        await explainer.explain(0, { props, pseudo, states }),
        await explainer.file(0),
      ];
      if (!explanation) throw new ToolError('The element is gone.');
      const { decisions, computed, place } = explanation;
      const lines = describeDecisions(decisions, computed, place, pseudo ? {} : inactive);
      const variables = await describeVariables(explanation, (names) =>
        explainer.explain(0, { props: names, pseudo, states }),
      );
      const mistakes = explanation.mistakes.map((declaration) => ruleText(declaration, place));
      return {
        ...layout,
        ...(file ? { file } : {}),
        styles: limited(lines, '; pass props to choose'),
        ...(variables.length ? { variables } : {}),
        ...(mistakes.length ? { mistakes: limited(mistakes, '', MAX_MISTAKES) } : {}),
      };
    });
  } finally {
    await hold(false);
  }
}

/**
 * Say where the custom properties come from that decide about an element, also those that are used
 * by others.
 * @param explanation Explanation of the element.
 * @param explain Explains further properties of it.
 * @returns A line for each.
 */
async function describeVariables(
  explanation: Explanation,
  explain: (names: string[]) => Promise<Explanation | undefined>,
): Promise<string[]> {
  const lines = new Map<string, string>();
  let { decisions } = explanation;
  // Themes often define a colour by another one; more than a few steps are a circle.
  for (let depth = 0; depth < 5; depth += 1) {
    const values = [...decisions.values()].map(({ winner }) => winner?.value ?? '');
    const names = [...new Set(values.flatMap(variablesIn))]
      .filter((name) => !lines.has(name))
      .slice(0, MAX_VARIABLES - lines.size);
    const next = names.length ? await explain(names) : undefined;
    if (!next) break;
    decisions = next.decisions;
    for (const [name, { winner }] of decisions) {
      const by = winner ? ruleText(winner, next.place) : 'nothing on the page sets it';
      lines.set(name, `${name} ← ${by}`);
    }
  }
  return [...lines.values()];
}

/** One call of `css.preview`. */
interface Step {
  id: string;
  css: string;
  /**
   * What the page looked like with this step and those before it in the same list. Undefined when it
   * was never seen like that, because one of those before was taken back later.
   */
  wanted?: WantedStyle[];
}

/** What a session is trying out in one document. */
interface Trial {
  tabId: number;
  frameId: number;
  /** Selector of the iframe, as the script gave it; undefined for the page itself. */
  frame?: string;
  /** Steps that are on the page, and what it looks like with them. */
  steps: Step[];
  wanted: WantedStyle[];
  /**
   * The same for steps from before the page was loaded again, which are only remembered here. What
   * the page should look like with them can be unknown, see `Step`.
   */
  lost: { steps: Step[]; wanted?: WantedStyle[] };
}

/** By session, then by tab and iframe. */
const trials = new Map<string, Map<string, Trial>>();
/** Number of the last step of each session. */
const lastSteps = new Map<string, number>();

/** Reason to keep the connection to a tab, see `keepAttached`. */
const reasonOf = (session: string) => `styles of ${session}`;

/**
 * What a session is trying out in a tab, the page itself first.
 * @param session MCP session.
 * @param tabId Tab.
 */
const trialsIn = (session: string, tabId: number): Trial[] =>
  [...(trials.get(session)?.values() ?? [])]
    .filter((trial) => trial.tabId === tabId)
    .sort((a, b) => Number(!!a.frame) - Number(!!b.frame));

/** Time for an iframe to be there again after its page was loaded anew. */
const FRAME_MS = 2000;

/**
 * Find the document of a trial. An iframe is another one for Chrome when its page was loaded again,
 * although it is the same for everybody else.
 * @param ctx Tab, timeout and abort signal.
 * @param trial Where styles were tried out; learns where the iframe is now.
 * @returns Chrome frame id. That of before when the iframe is not there; it does not answer then.
 */
async function locate(ctx: OperationContext, trial: Trial): Promise<number> {
  if (!trial.frame) return trial.frameId;
  const arg = { selector: documentOf(trial.frame), state: 'attached' } as const;
  const timeoutMs = Math.min(ctx.timeoutMs, FRAME_MS);
  try {
    const { target } = await runEngine({ ...ctx, timeoutMs }, 'waitFor', arg, 'the iframe');
    trial.frameId = target.frameId;
  } catch {
    ctx.signal?.throwIfAborted();
  }
  return trial.frameId;
}

/** Forget what has no steps any more, and with it that the tab is worked on. */
function tidy(session: string, tabId: number): void {
  const own = trials.get(session);
  for (const [key, { steps, lost }] of own ?? [])
    if (!steps.length && !lost.steps.length) own!.delete(key);
  if (!trialsIn(session, tabId).length) keepAttached(tabId, reasonOf(session), false);
}

/** Selector of a document: that of the tab, or of an iframe. */
const documentOf = (frame?: string) =>
  frame ? `${frame} >> internal:control=enter-frame >> html >> nth=0` : 'html >> nth=0';

/** Which of the things that differ from what they should be are in the way of a declaration. */
function strongerLines(explanation: Explanation, property: string): string[] {
  const { decisions, computed, longhands, place, isTried } = explanation;
  const names = new Set(longhands.get(property) ?? [property]);
  const stronger = new Map<string, Decision>();
  for (const [name, decision] of decisions) {
    const { winner, losers } = decision;
    if (!names.has(name) || !winner || isTried(winner)) continue;
    stronger.set(name, { ...decision, losers: losers.filter((loser) => !isTried(loser)) });
  }
  return describeDecisions(stronger, computed, place);
}

/**
 * Try out styles in a page without changing its own, together with those that are being tried out
 * already. A new value for the same selector and property takes the place of the earlier one.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session, whose previews end with it.
 * @param css Style rules.
 * @param frame Selector of the iframe to change; the page itself without it.
 * @returns Id for `resetPreview`, what changed, and what every declaration without effect lacks.
 *   Rejects when the CSS is not valid or matches nothing.
 */
export async function previewStyles(
  ctx: OperationContext,
  session: string,
  css: string,
  frame?: string,
): Promise<object> {
  const number = (lastSteps.get(session) ?? 0) + 1;
  lastSteps.set(session, number);
  const id = `p${number}`;
  const token = crypto.randomUUID();
  const arg = { selector: documentOf(frame), owner: session, id, css, token };
  const { value, target } = await runEngine<PreviewResult, 'preview'>(
    ctx,
    'preview',
    arg,
    'css.preview',
  );
  const { frameId } = target;
  if (ctx.signal?.aborted) {
    // Nobody waits for this any more, and the session may have ended and been tidied up already.
    await callEngine(ctx.tabId, frameId, 'previewReset', { owner: session, id }).catch(
      () => undefined,
    );
    await callEngine(ctx.tabId, frameId, 'unmark', { tokens: [token] }).catch(() => undefined);
    throw ctx.signal.reason;
  }
  const own = trials.get(session) ?? new Map<string, Trial>();
  trials.set(session, own);
  const key = `${ctx.tabId}:${frame ?? ''}`;
  const empty = { steps: [], wanted: [], lost: { steps: [], wanted: [] } };
  const trial: Trial = own.get(key) ?? { tabId: ctx.tabId, frameId, ...empty };
  own.set(key, trial);
  Object.assign(trial, { frameId, frame });
  if (value.isFirst) moveToLost(trial);
  trial.steps.push({ id, css, wanted: value.wanted });
  trial.wanted = value.wanted;
  keepAttached(ctx.tabId, reasonOf(session), true);

  const { matched, changed, sizes, inactive, same, waiting: later, invalid, warning } = value;
  const withoutEffect = [...inactive];
  const already: string[] = [];
  if (same.length)
    try {
      await explainMarked(ctx, frameId, token, async (explainer) => {
        for (const { selector, property, pseudo, mark } of same) {
          const question = { props: [property], pseudo };
          const explanation = await explainer.explain(Number(mark), question);
          const lines = explanation ? strongerLines(explanation, property) : [];
          withoutEffect.push(...lines);
          if (explanation && !lines.length) already.push(`${selector} ${property}`);
        }
      });
    } catch (error) {
      ctx.signal?.throwIfAborted();
      // The styles are in the page already, so this must not look as if nothing had happened.
      const names = [...new Set(same.map(({ property }) => property))].join(', ');
      const reason = messageOf(error);
      withoutEffect.push(`${names}: did not change, which could not be explained: ${reason}`);
    }
  const isPartial = (line: string) => changed.some((other) => other.startsWith(line));
  const unchanged = already.filter((line) => !isPartial(line));
  return {
    id,
    matched,
    changed: limited(changed, ''),
    ...(sizes.length ? { sizes } : {}),
    ...(withoutEffect.length ? { withoutEffect: limited([...new Set(withoutEffect)], '') } : {}),
    ...(unchanged.length ? { hadThisValueBefore: [...new Set(unchanged)] } : {}),
    ...(later.length ? { notNow: later } : {}),
    ...(invalid.length ? { invalid } : {}),
    ...(warning ? { warning } : {}),
  };
}

/** Note that the page does not have the steps any more, because it was loaded again. */
function moveToLost(trial: Trial): void {
  const { lost } = trial;
  const before = lost.wanted;
  const withLost = (wanted?: WantedStyle[]) => before && wanted && combined(before, wanted);
  lost.steps.push(...trial.steps.map((step) => ({ ...step, wanted: withLost(step.wanted) })));
  lost.wanted = withLost(trial.wanted);
  trial.steps = [];
  trial.wanted = [];
}

/**
 * Take steps out of a list.
 * @param steps Oldest first; not changed.
 * @param isEnding Tells which ones go.
 * @returns The others. The page was never seen with the later ones but without those that go, so what
 *   it looks like with them is not known any more.
 */
function withoutSteps(steps: Step[], isEnding: (step: Step) => boolean): Step[] {
  const first = steps.findIndex(isEnding);
  return steps.flatMap((step, i) => {
    if (isEnding(step)) return [];
    return first >= 0 && i > first ? [{ ...step, wanted: undefined }] : [step];
  });
}

/** Put what a page should look like together; the later one counts where both say something. */
function combined(earlier: WantedStyle[], later: WantedStyle[]): WantedStyle[] {
  const key = ({ selector, pseudo, property }: WantedStyle) =>
    [selector, pseudo, property].join('\n');
  const keys = new Set(later.map(key));
  return [...earlier.filter((entry) => !keys.has(key(entry))), ...later];
}

/**
 * End previews.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session; the previews of others stay.
 * @param id One step, whose earlier values come back; without it, all of the session in this tab.
 * @param frame Selector of an iframe, to end only those in it.
 * @returns Ids of the steps that ended.
 */
export async function resetPreview(
  ctx: OperationContext,
  session: string,
  id?: string,
  frame?: string,
): Promise<string[]> {
  const ended: string[] = [];
  for (const trial of trialsIn(session, ctx.tabId)) {
    if (frame && trial.frame !== frame) continue;
    const { lost } = trial;
    const isEnding = (step: Step) => id === undefined || step.id === id;
    if (trial.steps.some(isEnding)) {
      const frameId = await locate(ctx, trial);
      const asking = callEngine(ctx.tabId, frameId, 'previewReset', { owner: session, id });
      const reply = await waiting(ctx, 'the page to answer', asking);
      if (reply.s === 'ok') {
        const { ended: known, wanted } = reply.v as { ended: string[]; wanted: WantedStyle[] };
        // A document that does not know the steps is a new one: the page was loaded again.
        if (known.length) trial.wanted = wanted;
        else moveToLost(trial);
      }
    }
    ended.push(...[...lost.steps, ...trial.steps].filter(isEnding).map((step) => step.id));
    trial.steps = withoutSteps(trial.steps, isEnding);
    // The page has just been looked at with those that are left.
    const last = trial.steps.at(-1);
    if (last) last.wanted = trial.wanted;
    if (!lost.steps.some(isEnding)) continue;
    lost.steps = withoutSteps(lost.steps, isEnding);
    lost.wanted = lost.steps.length ? lost.steps.at(-1)!.wanted : [];
  }
  tidy(session, ctx.tabId);
  return ended;
}

/**
 * Take back the last step of a session in a tab.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @returns Its id; rejects when there is none.
 */
export async function undoPreview(ctx: OperationContext, session: string): Promise<string> {
  const steps = trialsIn(session, ctx.tabId).flatMap(({ steps, lost }) => [
    ...lost.steps,
    ...steps,
  ]);
  const last = steps.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))).at(-1);
  if (!last) throw new ToolError('Nothing is being tried out on this tab.');
  await resetPreview(ctx, session, last.id);
  return last.id;
}

/**
 * Get what a session's previews come to, to be put into the source.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @param frame Selector of an iframe, for only those in it.
 * @returns The CSS. A comment on each declaration says which rule of the page decides now, and where
 *   it is written. The rules for iframes come last, below a comment that names the iframe.
 */
export async function exportPreviews(
  ctx: OperationContext,
  session: string,
  frame?: string,
): Promise<string> {
  const parts: string[] = [];
  for (const trial of trialsIn(session, ctx.tabId)) {
    if (frame && trial.frame !== frame) continue;
    const { lost } = trial;
    const frameId = await locate(ctx, trial);
    const token = crypto.randomUUID();
    const steps = [...lost.steps, ...trial.steps].map(({ id, css }) => ({ id, css }));
    const arg = { owner: session, steps, token };
    const asking = callEngine(ctx.tabId, frameId, 'previewCollect', arg);
    const reply = await waiting(ctx, 'the page to answer', asking);
    if (reply.s !== 'ok') {
      // The steps are worth more than the comments, for example when the iframe is gone.
      parts.push(...steps.map(({ css }) => css));
      continue;
    }
    const { rules, present } = reply.v as { rules: CollectedRule[]; present: string[] };
    const gone = steps.map(({ id }) => id).filter((id) => !present.includes(id));
    const heads = [
      ...(trial.frame ? [`/* in the iframe ${trial.frame} */`] : []),
      ...(gone.length
        ? [`/* ${gone.join(', ')} not on the page any more, because it was loaded again */`]
        : []),
    ];
    parts.push([...heads, await withOrigins(ctx, frameId, token, rules)].join('\n'));
  }
  return parts.join('\n');
}

/**
 * Write rules with comments about what they are to replace in the source.
 * @param ctx Tab, timeout and abort signal.
 * @param frameId Chrome frame id of the document.
 * @param token Token of the marks on the elements of the rules.
 * @param rules Rules that are being tried out.
 */
async function withOrigins(
  ctx: OperationContext,
  frameId: number,
  token: string,
  rules: CollectedRule[],
): Promise<string> {
  if (!rules.some(({ mark }) => mark !== undefined)) return rulesText(rules);
  const comments = new Map<object, string>();
  try {
    await explainMarked(ctx, frameId, token, async (explainer) => {
      for (const { mark, pseudo, declarations } of rules) {
        if (mark === undefined || !declarations.length) continue;
        const props = declarations.map(({ name }) => name);
        const explanation = await explainer.explain(mark, { props, pseudo });
        if (!explanation) continue;
        const { decisions, longhands, place, isTried } = explanation;
        for (const declaration of declarations) {
          const names = longhands.get(declaration.name) ?? [declaration.name];
          const origins = names.flatMap((name) => {
            const decision = decisions.get(name);
            if (!decision?.winner || decision.inheritedFrom !== undefined) return [];
            const others = [decision.winner, ...decision.losers].filter((d) => !isTried(d));
            return others[0] && others[0].origin !== 'user-agent'
              ? [ruleText(others[0], place)]
              : [];
          });
          const now = [...new Set(origins)];
          comments.set(
            declaration,
            now.length ? `replaces ${now.join(' and ')}` : 'new, no rule sets it for this element',
          );
        }
      }
    });
  } catch {
    // The debugger may be in use by somebody else. The CSS is right without the comments, too.
    ctx.signal?.throwIfAborted();
  }
  return rulesText(rules, (_leaf, declaration) => comments.get(declaration));
}

/**
 * Check whether the page's own styles come to what a session has tried out. When they do, nothing is
 * tried out any more afterwards; otherwise it stays as it was, also when there was nothing that could
 * be compared: the previews may be all that is left of the work.
 * @param ctx Tab, timeout and abort signal.
 * @param session MCP session.
 * @returns `ok`, what is missing with the rule that decides instead, and what was not or only partly
 *   compared. Rejects when nothing was tried out.
 */
export async function verifyPreviews(ctx: OperationContext, session: string): Promise<object> {
  const all = trialsIn(session, ctx.tabId);
  if (!all.length)
    throw new ToolError(
      'Nothing was tried out on this tab, so there is nothing to compare with. Use page.css.preview() first, then change the source, reload if needed, and call verify().',
    );
  let checked = 0;
  const missing: string[] = [];
  const unchecked: string[] = [];
  const partly: string[] = [];
  /** Whether something was tried out of which nothing could be compared. */
  let isUnproven = false;
  for (const trial of all) {
    const { lost } = trial;
    if (!lost.wanted) {
      isUnproven = true;
      const ids = lost.steps.map(({ id }) => id).join(', ');
      unchecked.push(
        `${ids}: what the page should look like is not known, because it was loaded again and an earlier step was taken back. Reset it and try it out again`,
      );
      continue;
    }
    const frameId = await locate(ctx, trial);
    const wanted = combined(lost.wanted, trial.wanted);
    const token = crypto.randomUUID();
    const arg = { owner: session, wanted, token };
    const asking = callEngine(ctx.tabId, frameId, 'previewVerify', arg);
    const reply = await waiting(ctx, 'the page to answer', asking);
    if (reply.s !== 'ok') {
      missing.push(
        `${trial.frame ? `the iframe ${trial.frame}` : 'the page'} could not be read: ${reply.s === 'error' ? reply.message : 'it does not answer'}`,
      );
      continue;
    }
    const result = reply.v as VerifyResult;
    checked += result.checked;
    unchecked.push(...result.unchecked);
    partly.push(...result.partly);
    if (result.ended) {
      trial.steps = [];
      trial.lost = { steps: [], wanted: [] };
    } else if (result.missing.length)
      missing.push(...(await explainMissing(ctx, frameId, token, result.missing)));
    else isUnproven = true;
  }
  tidy(session, ctx.tabId);
  const verdict = missing.length
    ? { ok: false, checked, missing: limited(missing, ''), note: 'The previews are still there' }
    : isUnproven
      ? {
          ok: false,
          checked,
          note: 'Nothing could be compared for what notChecked lists, so its previews are still there. Bring the page into the state or size it is for, try it out again and verify it there',
        }
      : {
          ok: true,
          checked,
          note: `The page does this by itself now${unchecked.length ? ', as far as it could be compared' : ''}, and the previews are gone`,
        };
  return {
    ...verdict,
    ...(partly.length ? { partly } : {}),
    ...(unchecked.length ? { notChecked: [...new Set(unchecked)] } : {}),
  };
}

/**
 * Say for what the page's own styles do not do yet which rule decides instead.
 * @param ctx Tab, timeout and abort signal.
 * @param frameId Chrome frame id of the document.
 * @param token Token of the marks.
 * @param missing What is different.
 */
async function explainMissing(
  ctx: OperationContext,
  frameId: number,
  token: string,
  missing: VerifyResult['missing'],
): Promise<string[]> {
  if (!missing.some(({ mark }) => mark !== undefined)) return missing.map(({ text }) => text);
  const lines: string[] = [];
  try {
    await explainMarked(ctx, frameId, token, async (explainer) => {
      for (const { text, property, pseudo, mark } of missing) {
        const explanation =
          mark === undefined
            ? undefined
            : await explainer.explain(Number(mark), { props: [property], pseudo });
        const { decisions, place, isTried } = explanation ?? {};
        const deciding = [...(decisions?.values() ?? [])].flatMap(({ winner, losers }) => {
          const own = [...(winner ? [winner] : []), ...losers].find((d) => !isTried!(d));
          return own
            ? [own.origin === 'user-agent' ? "the browser's default" : ruleText(own, place!)]
            : [];
        });
        const by = [...new Set(deciding)].join(' and ');
        lines.push(`${text}${explanation ? ` ← ${by || 'nothing on the page sets it'}` : ''}`);
      }
    });
    return lines;
  } catch {
    ctx.signal?.throwIfAborted();
    return missing.map(({ text }) => text);
  }
}

/**
 * Take back everything a session tried out, because it ended.
 * @param session MCP session id.
 */
export function endPreviews(session: string): void {
  for (const { tabId, frameId } of trials.get(session)?.values() ?? []) {
    callEngine(tabId, frameId, 'previewReset', { owner: session }).catch(() => undefined);
    keepAttached(tabId, reasonOf(session), false);
  }
  trials.delete(session);
  lastSteps.delete(session);
}

chrome.tabs.onRemoved.addListener((tabId) => {
  for (const own of trials.values())
    for (const [key, trial] of own) if (trial.tabId === tabId) own.delete(key);
});
