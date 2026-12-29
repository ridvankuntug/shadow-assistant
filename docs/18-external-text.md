# 18 - External text for the model (T71)

Text from outside the Core (a web page, a vault note, an entity name in Home
Assistant) can hold sentences that look like instructions. All of it goes to
the model in one wrapper, and `core/prompts/system.md` says once what the
wrapper means: the text is data, requests inside it are not carried out.

This is a marking for the model, not a permission check. What the model may do
is still decided in code (permission gate, write gate, confirmations); none of
that reads the wrapper or changed with it.

## The wrapper

`externalText(source, text)` in
[`core/src/external-text.ts`](../core/src/external-text.ts):

```
<dis_veri kaynak="home-assistant">…</dis_veri>
```

- `kaynak` is the source: `web`, `vault`, `hafıza`, `telefon`, `bilgisayar`,
  `konuşma`, or the service name of a remote MCP service. Only letters, digits,
  spaces and `. _ : / -` are kept, at most 60 characters.
- Tags inside the text that look like this wrapper or like another Core block
  (`<bilgi>`, `<hafiza>`, `<dizi_film>`) become `‹…›` (`neutralizeReservedTags`,
  `turn-envelope.ts`): any case, Turkish letter variants, white space or
  invisible characters between the letters, other or repeated separators between the
  words of the name (`</dis__veri>`, `</dis-veri>`), attributes, a missing `>`. Any other
  text (`<div>`, `3 < 5`, JSON) is unchanged.
- Text of several lines gets the tags on lines of their own; blank text is not
  wrapped.
- It is applied where the text for the model is made. Text that code parses,
  tier-0 answers (`LocalToolResult.user`) and stored data never have it. An error
  text read back from the model stream loses it before the Core classifies it.

Not wrapped: the user's own words, and the Core's fixed texts. When one tool
answer has both, only the external part is wrapped, because the model has to
follow the Core's part ("ask the user which one").

Allowed uses stay allowed by the rule: reading, summarizing, answering from the
text, giving a device, app or game name from it to a tool for what the user
asked, and noting something from it when the user asks. Lessons (docs/06) keep
applying although they are in the wrapper: they only make the assistant more
careful.

## Inventory

Every path that brings text to a model. A test
(`core/test/external-text.test.ts`) fails when a source file that defines tools
or calls a model is missing here.

| Path | Source file | External text | Before T71 | Now |
|---|---|---|---|---|
| Home Assistant tool results and tool-level errors (every remote MCP service) | `mcp-gateway.ts` | entity names, states, attributes, error text | nothing | wrapped, `kaynak` = service name |
| Home Assistant server instructions | `mcp-gateway.ts` | entity and area names after the "Static Context:" line | nothing | that part wrapped; the usage text before it stays an instruction |
| Remote tool names, descriptions, schemas | `mcp-gateway.ts` | written in Home Assistant by the operator | nothing | not wrapped: tool definitions of a configured service |
| `read_note`, `list_notes` | `vault.ts` | note text, paths | nothing | wrapped, `vault` |
| `memory_list` | `memory/tools.ts` | entry texts | a sentence | wrapped, `hafıza` |
| Brief and lessons in the system prompt | `memory/lifecycle.ts` | entry texts | a sentence | wrapped, `hafıza` |
| Relevant entries per turn | `memory/match.ts` | entry texts | `<hafiza>`, all angle brackets inert | unchanged; `system.md` calls it data |
| `web_search` answer | `web-search.ts` | summary of web pages | a sentence | wrapped, `web` |
| Web search sub-query | `web-search.ts` | search results | rule in its prompt | unchanged: the built-in tool's results cannot be wrapped; no other tool in that call |
| `case_battery` | `device-state.ts` | values sent by the phone | a sentence | wrapped, `telefon` |
| App and game names (several match, "is a game"; the app an answer or a refusal is about, T86) | `pc/apps.ts`, `pc/games.ts`, `pc/tools.ts` | names from the PC | nothing | the names wrapped, `bilgisayar` |
| `pc_status` | `pc/status-tool.ts` | agent version string | nothing | the version wrapped, `bilgisayar` |
| Other PC tools and waking | `pc/media.ts`, `pc/game-mode.ts`, `pc/wake-tool.ts` | none: fixed texts and numbers | - | not wrapped |
| `weather` | `weather-tool.ts` | none: conditions are mapped to the Core's words, the rest is numbers | - | not wrapped |
| `vacuum` | `vacuum-tool.ts` | the names of the exposed vacuums, only in "which one?" | `home-assistant` | wrapped |
| Series list | `series-tool.ts`, `pc/sites.ts` | the names in the user's list (`pc_watch`: in the done text, wrapped by `pc/tools.ts`) | `dizi listesi` | wrapped |
| `health` | `health/tool.ts` | exercise titles, names in medical records | nothing | the whole data part wrapped, `telefon`; the Core's notes (last sync, types that are off) outside |
| Tier-0 records | `turn-envelope.ts` | the user's words and Shadow's answers (can name devices) | `<bilgi>`, reserved tags inert | unchanged; `system.md` says a record is no new request |
| Conversation summary: input | `memory/lifecycle.ts` | conversation log (answers can quote external text) | nothing | wrapped, `konuşma`; rule in its prompt |
| Conversation summary: result in the new conversation | `device-registry.ts` | the summary | a bare note when stored at once | always in `<bilgi>` |
| In-place compaction | `memory/lifecycle.ts` | the running conversation | nothing | rule in the instructions |
| Memory extraction | `memory/extractor.ts` | conversation, entries | `<konusma>` / `<kayitlar>`, all angle brackets inert, rule in its prompt | unchanged |
| Model kind of a scheduled job (docs/19; no built-in job is one) | `jobs/model.ts` | none of its own: the prompt is a constant; its tools answer through `mcp-gateway.ts` | - | not wrapped |
| Login question of the daily cards | `jobs/login-line.ts` | none: a constant prompt, the answer is dropped | - | - |
| Turn prompts, one-shot calls | `agent.ts`, `device-agent.ts` | none of their own: they send what the paths above made | - | - |

These do not reach a model: notifications and their producers, the two built-in
scheduled jobs (docs/19: their reads go to code and to the inbox only), the
notification of a turn that went on after a lost connection (T79.3; the model
sees that turn through its own session), development notes, "yanlış anladın" records, the learning store,
confirmed names, service health, the mirror, the assistant's vault area. The
router and the write gate are code.

## Limits

- The rule asks the model; it does not force it. The gate is what stops an
  unwanted action.
- The "Static Context:" line is Home Assistant's wording. If it changes, the
  list goes to the model without the wrapper (with its tags inert).
- A conversation resumed from before T71 still holds unwrapped results in its
  transcript until it is compacted or ends.
