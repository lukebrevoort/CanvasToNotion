import type { Client } from "@notionhq/client";
import type { AssignmentRow } from "../store/db.js";

/**
 * Page body layout (settled design):
 *
 *   ## 📋 Assignment Details     ← sync-owned; replaced on every change
 *      <facts list + description rendered as blocks>
 *   ## 🗒️ Notes                  ← humans & agents; sync NEVER touches
 *   ## 🕘 Activity               ← sync appends change-log entries
 *
 * Section headings are the delimiters: everything between DETAILS and NOTES
 * is sync-owned; everything after NOTES stays untouched except that Activity
 * entries are appended at the bottom.
 */

export const DETAILS_HEADING = "📋 Assignment Details";
export const NOTES_HEADING = "🗒️ Notes";
export const ACTIVITY_HEADING = "🕘 Activity";

type Block = Record<string, any>;
type RichText = Record<string, any>[];

interface Format {
  href?: string;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

const ENTITIES: Record<string, string> = {
  nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#?\w+);/g, (_, e: string) => ENTITIES[e] ?? `&${e};`);
}

/** Parses inline HTML into Notion rich_text, preserving links, bold, italic, and code. */
export function inlineRichText(html: string): RichText {
  const segments: { text: string; format: Format }[] = [];
  const stack: Format[] = [{}];
  const top = (): Format => stack[stack.length - 1] ?? {};
  const pushText = (text: string, fmt: Format) => {
    if (!text) return;
    const last = segments[segments.length - 1];
    if (last && JSON.stringify(last.format) === JSON.stringify(fmt)) last.text += text;
    else segments.push({ text, format: { ...fmt } });
  };

  const re = /<br\s*\/?>|<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>|([^<]+)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (m[2] != null) {
      pushText(decodeEntities(m[2]), top());
      continue;
    }
    if (/^<br/i.test(m[0])) {
      pushText("\n", top());
      continue;
    }
    const tag = m[1]!.toLowerCase();
    if (m[0].startsWith("</")) {
      if (["a", "strong", "b", "em", "i", "code"].includes(tag) && stack.length > 1) stack.pop();
      continue;
    }
    const fmt = { ...top() };
    if (tag === "a") {
      const href = m[0].match(/href=["']([^"']+)["']/i)?.[1];
      if (href) fmt.href = href;
    }
    if (tag === "strong" || tag === "b") fmt.bold = true;
    if (tag === "em" || tag === "i") fmt.italic = true;
    if (tag === "code") fmt.code = true;
    stack.push(fmt);
  }

  return segments
    .map((s) => {
      const f = s.format;
      return {
        type: "text",
        text: { content: s.text, ...(f.href ? { link: { url: f.href } } : {}) },
        annotations: {
          bold: Boolean(f.bold), italic: Boolean(f.italic), code: Boolean(f.code),
          strikethrough: false, underline: false, color: "default",
        },
      };
    })
    .filter((r) => r.text.content.length > 0);
}

function collapse(s: string): string {
  return s.replace(/\s+/g, " ").trim().slice(0, 1900);
}

/** Minimal HTML block splitter — avoids a DOM dependency. */
class DOMParserLike {
  constructor(private html: string) {}
  blocks(): { kind: string; inner: string }[] {
    const out: { kind: string; inner: string }[] = [];
    const re = /<(h1|h2|h3|li|p)\b[^>]*>([\s\S]*?)<\/\1>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.html))) {
      out.push({ kind: m[1]!.toLowerCase(), inner: m[2] ?? "" });
    }
    // Fallback: if no block tags matched, treat whole thing as one paragraph.
    if (out.length === 0 && collapse(stripTags(this.html))) {
      out.push({ kind: "p", inner: this.html });
    }
    return out;
  }
}

function stripTags(html: string): string {
  return collapse(decodeEntities(html.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")));
}

/** Renders HTML as Notion blocks: headings, list items, and paragraphs with inline formatting. */
export function htmlToBlocks(html: string): Block[] {
  if (!html) return [];
  const blocks: Block[] = [];

  for (const node of new DOMParserLike(html).blocks()) {
    const rt = inlineRichText(node.inner);
    if (rt.length === 0) continue;
    switch (node.kind) {
      case "h1":
        blocks.push({ object: "block", type: "heading_1", heading_1: { rich_text: rt } });
        break;
      case "h2":
        blocks.push({ object: "block", type: "heading_2", heading_2: { rich_text: rt } });
        break;
      case "h3":
        blocks.push({ object: "block", type: "heading_3", heading_3: { rich_text: rt } });
        break;
      case "li":
        blocks.push({ object: "block", type: "bulleted_list_item", bulleted_list_item: { rich_text: rt } });
        break;
      default:
        blocks.push({ object: "block", type: "paragraph", paragraph: { rich_text: rt } });
    }
  }
  return blocks.slice(0, 90); // Notion allows ≤100 children per append
}

function richText(text: string, href?: string) {
  return [{ type: "text", text: { content: text, ...(href ? { link: { url: href } } : {}) } }];
}

function heading(level: 1 | 2 | 3, text: string): Block {
  const type = `heading_${level}`;
  return { object: "block", type, [type]: { rich_text: richText(text) } };
}

function fmtDate(iso: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
  return new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

function fact(label: string, value: string | null | undefined): Block | null {
  if (!value) return null;
  return {
    object: "block",
    type: "bulleted_list_item",
    bulleted_list_item: { rich_text: richText(`${label}: ${value}`) },
  };
}

/**
 * Details section: a skimmable facts list first (agents and humans read this
 * without opening the description), then the full Canvas description.
 */
export function detailsBlocks(
  assignment: AssignmentRow,
  opts: { status?: string; canvasDomain?: string } = {},
): Block[] {
  const blocks: Block[] = [heading(2, DETAILS_HEADING)];

  const due = assignment.calendar_due_at ?? assignment.due_at;
  const facts: (Block | null)[] = [
    fact("Due", due ? fmtDate(due) : null),
    fact("Unlock", assignment.unlock_at ? fmtDate(assignment.unlock_at) : null),
    fact("Lock", assignment.lock_at ? fmtDate(assignment.lock_at) : null),
    fact("Points", assignment.points_possible != null ? String(assignment.points_possible) : null),
    fact("Status", opts.status),
    fact("Submitted", assignment.sub_submitted_at ? fmtDate(assignment.sub_submitted_at) : null),
    fact(
      "Score",
      assignment.sub_score != null
        ? `${assignment.sub_score}${assignment.points_possible ? ` / ${assignment.points_possible}` : ""}${assignment.sub_grade ? ` (${assignment.sub_grade})` : ""}`
        : null,
    ),
    fact("Attempts", assignment.sub_attempts != null ? String(assignment.sub_attempts) : null),
    fact("Late", assignment.sub_late ? "yes" : null),
    fact("Missing", assignment.sub_missing ? "yes" : null),
    fact(
      "Submission types",
      assignment.submission_types && assignment.submission_types !== "[]"
        ? JSON.parse(assignment.submission_types).join(", ")
        : null,
    ),
  ];
  blocks.push(...(facts.filter((b): b is Block => b !== null)));

  if (opts.canvasDomain) {
    blocks.push({
      object: "block",
      type: "bulleted_list_item",
      bulleted_list_item: {
        rich_text: richText(
          "Open in Canvas",
          `https://${opts.canvasDomain}/courses/${assignment.course_id}/assignments/${assignment.canvas_id}`,
        ),
      },
    });
  }

  const description = htmlToBlocks(assignment.description_html ?? "");
  if (description.length > 0) {
    blocks.push(heading(3, "Description"));
    blocks.push(...description);
  }
  return blocks;
}

export function activityBlock(entry: string): Block {
  return { object: "block", type: "paragraph", paragraph: { rich_text: richText(entry) } };
}

export function detailsAppendBatches(details: Block[]): Block[][] {
  const batches: Block[][] = [];
  for (let i = 0; i < details.length; i += 90) batches.push(details.slice(i, i + 90));
  return batches;
}

export function detailsAppendPosition(after: string | undefined) {
  return after ? { type: "after_block" as const, after_block: { id: after } } : { type: "start" as const };
}

/**
 * Replace only the Details section. Notes (including nested children), Activity,
 * and unrecognized content keep their original block IDs and are never copied.
 * Insert the complete replacement first, then remove old Details in reverse
 * order so its heading survives interrupted cleanup and bounds the next retry.
 */
export async function replaceDetailsSection(
  client: Client,
  pageId: string,
  newDetails: Block[],
): Promise<void> {
  const isHeading = (block: Block, text: string) =>
    block.type === "heading_2" && blockText(block) === text;
  if (!newDetails[0] || !isHeading(newDetails[0], DETAILS_HEADING)) {
    throw new Error("Replacement details must start with the Assignment Details heading");
  }

  const listChildren = async (): Promise<(Block & { id: string })[]> => {
    const blocks: (Block & { id: string })[] = [];
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.blocks.children.list({ block_id: pageId, page_size: 100, start_cursor: cursor });
      blocks.push(...page.results as (Block & { id: string })[]);
      if (page.has_more && (!page.next_cursor || cursors.has(page.next_cursor))) {
        throw new Error("Incomplete Notion block pagination");
      }
      cursor = page.has_more ? page.next_cursor! : undefined;
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return blocks;
  };
  const results = await listChildren();

  // Only an empty page can safely be initialized without a known ownership
  // boundary. On an existing page, a missing/renamed Notes heading needs repair.
  if (results.length === 0) {
    const initialized = await client.blocks.children.append({
      block_id: pageId,
      children: [heading(2, NOTES_HEADING), {
        object: "block", type: "paragraph",
        paragraph: { rich_text: richText("(write your notes here — sync never touches this section)") },
      }] as any,
    });
    if (initialized.results.length !== 2) throw new Error("Incomplete Notes initialization response");
    results.push(...initialized.results as (Block & { id: string })[]);
    // The API can return partial block objects; use the known heading payload.
    results[0] = { ...heading(2, NOTES_HEADING), id: results[0]!.id };
  }

  const notesIndex = results.findIndex(b => isHeading(b, NOTES_HEADING));
  if (notesIndex < 0) throw new Error("Notes heading missing; refusing to replace an unbounded Details section");
  const activityIndex = results.findIndex(b => isHeading(b, ACTIVITY_HEADING));
  const boundary = activityIndex >= 0 ? Math.min(notesIndex, activityIndex) : notesIndex;
  const detailsIndex = results.findIndex((b, i) => i < boundary && isHeading(b, DETAILS_HEADING));
  const insertIndex = detailsIndex >= 0 ? detailsIndex : boundary;
  const oldDetails = detailsIndex >= 0 ? results.slice(detailsIndex, boundary) : [];

  let after = results[insertIndex - 1]?.id;
  for (const children of detailsAppendBatches(newDetails)) {
    const appended = await client.blocks.children.append({
      block_id: pageId,
      children: children as any,
      position: detailsAppendPosition(after),
    });
    let created: { id: string }[] = appended.results;
    const knownIds = new Set(results.map(b => b.id));
    // Append responses are paginated and need not include every created block.
    // Never infer success from the count alone or anchor to an existing block.
    if (appended.has_more || created.length !== children.length ||
        created.some(b => !b.id || knownIds.has(b.id)) ||
        new Set(created.map(b => b.id)).size !== children.length) {
      const observed = await listChildren();
      const start = after ? observed.findIndex(b => b.id === after) + 1 : 0;
      const end = observed.findIndex(b => b.id === results[insertIndex]!.id);
      const inserted = observed.slice(start, end);
      if ((after && start === 0) || end < start || inserted.length !== children.length ||
          inserted.some((b, index) => !b.id || knownIds.has(b.id) || !matchesRequest(children[index], b)) ||
          new Set(inserted.map(b => b.id)).size !== children.length) {
        throw new Error("Incomplete Details append readback; keeping previous details");
      }
      created = inserted;
    }
    after = created.at(-1)!.id;
  }

  // Keep the old heading until all of its contents have been removed. On retry,
  // any partial or duplicate Details sections remain before the same boundary.
  for (const block of oldDetails.reverse()) await client.blocks.delete({ block_id: block.id });
}

function blockText(block: { type?: string; [k: string]: unknown }): string {
  const t = block.type;
  if (!t) return "";
  const data = block[t] as { rich_text?: { plain_text?: string; text?: { content?: string } }[] } | undefined;
  return (data?.rich_text ?? []).map((r) => r.plain_text ?? r.text?.content ?? "").join("");
}

/** Match supplied fields only: Notion adds IDs, timestamps and default styling. */
function matchesRequest(expected: unknown, observed: unknown, fieldPath = ""): boolean {
  if (typeof expected === "string" && typeof observed === "string" &&
      /\.rich_text\[\]\.text\.link\.url$/.test(fieldPath)) {
    return equivalentRichTextUrl(expected, observed);
  }
  if (Array.isArray(expected)) {
    return Array.isArray(observed) && expected.length === observed.length &&
      expected.every((value, index) => matchesRequest(value, observed[index], `${fieldPath}[]`));
  }
  if (expected !== null && typeof expected === "object") {
    return observed !== null && typeof observed === "object" &&
      Object.entries(expected).every(([key, value]) =>
        matchesRequest(value, (observed as Record<string, unknown>)[key], `${fieldPath}.${key}`));
  }
  return expected === observed;
}

/** Notion may percent-encode query characters in persisted rich-text URLs.
 * Compare only that demonstrated normalization; never normalize destinations,
 * encoded paths, fragments, parameter order, duplicate keys or malformed UTF-8.
 */
export function equivalentRichTextUrl(expected: string, observed: string): boolean {
  if (expected === observed) return true;
  const parts = (value: string) => {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    const match = /^(https?:\/\/[^?#]+)\?([^#]*)(#.*)?$/.exec(value);
    if (!match) return null;
    const query = match[2]!.split("&").map(parameter => {
      const equal = parameter.indexOf("=");
      const decode = (part: string) => decodeURIComponent(part.replace(/\+/g, " "));
      return [equal >= 0, decode(equal >= 0 ? parameter.slice(0, equal) : parameter),
        equal >= 0 ? decode(parameter.slice(equal + 1)) : ""];
    });
    return [match[1], query, match[3] ?? ""];
  };
  try {
    const left = parts(expected), right = parts(observed);
    return left !== null && right !== null && JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}
