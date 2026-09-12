# Product vision

_Written before the build started; the README describes what was built._

## What this document is

This is a **vision + prototype-scope** document, not a tech/stack commitment. It fixes *what* we're building and *why*, and defines the sharpest possible first prototype. Architecture, stack, and implementation come in a follow-up planning pass once this vision is confirmed.

## The vision

Today's meeting agents (tl;dv, Otter, Fireflies) are **passive recorders**: join, transcribe, summarize. UsefulNote is an **active participant** — an AI teammate that attends meetings.

> A meeting participant that listens, sees, remembers, and contributes — so meetings produce decisions and answers, not just transcripts. Its capabilities are open-ended: whatever tools, access, and permissions you grant it, it can act on.

Two things make this more than a notetaker:
1. **Cross-meeting memory** — it remembers past decisions, action items, and context. (The moat vs. tl;dv.)
2. **An openclaw-style tool system** — the agent is a general tool-using loop; the meeting is one I/O surface. Users register tools (search a wiki, create a Jira ticket, query a DB, fetch a doc) with scoped permissions, and the agent can invoke them. Extensibility is a first-class product requirement, not an afterthought.

### Core mental model: an event-driven agent triggered by a live meeting

The product is the **Claude Code / Cursor agent harness with a different trigger**: instead of a user prompt, the trigger is a **live meeting event stream**. The meeting is just I/O; the tools/skills/plugins are the product.

Crucially, **proactivity is not "trying to say something."** It is the agent autonomously deciding *whether an action is warranted* — and **speaking is just one action among many**. "Chime in" collapses into a single tool (`post_message`) alongside `create_ticket`, `search_docs`, `update_notes`, etc. This unifies proactive speaking and proactive acting under one tool-calling loop.

This shifts the hard problem away from "generate a good answer" toward two novel pieces:
- **Gating policy** — when to act (evaluated on utterance boundaries, not every token), so the agent is neither spammy nor over-eager.
- **Autonomy/permission levels per tool** — suggest → act-with-confirmation → act-autonomously (mirrors Cursor/Claude Code's permission model).

### Control channels: how users direct the agent

Users steer the agent's actions through two input channels, both feeding the same loop:
- **Meet chat box (typed)** — explicit, unambiguous, no wake-word, trivially reliable. Primary command channel for the prototype (e.g. `@agent create a ticket for that`). Best for precise commands and anything you don't want to say aloud.
- **Voice (spoken directions)** — natural and hands-free; comes essentially free from the streaming STT pipeline. Added requirement: **addressing detection** (wake-word like "Hey Note…" or an addressed-intent classifier) to tell a direction-to-the-agent from normal meeting talk.

Symmetry worth noting: **voice-in already exists via STT**; **voice-out (TTS)** is the deferred piece. Prototype output stays text (chat/side-panel). Recommendation: chat is the always-reliable primary channel; voice directions are a fast-follow once the addressing/wake-word layer exists.

## Capability layers (easy to hard)

- **Perceive** — diarized live transcript (who said what); read shared screen (OCR/visual understanding). *Screen understanding is a stretch item for the first prototype.*
- **Remember** — persistent memory across meetings; retrievable context.
- **Assist (reactive)** — answer when directly addressed ("what did we decide last week about X?"), pull facts, run tools.
- **Contribute (proactive)** — decide *when* it has something worth saying, "raise hand," then post. Hardest/most novel — stretch goal for the prototype.
- **Act** — capture decisions/action items; run user-provided tools during or after the meeting.

## Roles model (not one monolithic agent)

Behind the scenes, split responsibilities so each agent's job is narrow and predictable:
- **Scribe** — transcript, notes, decisions, memory writes.
- **Researcher** — reactive Q&A, memory recall, tool invocation.
- **Facilitator** — proactive chime-in decisions (stretch).

For the prototype these can share one orchestration loop but remain conceptually distinct.

## First prototype scope (locked)

- **Platform:** Google Meet only.
- **Interaction:** Text only (no TTS). Agent reads via live transcript; responds/chimes in via text (meeting chat and/or a side panel).
- **Core loop:** an extensible tool-using agent — perceive (transcript) -> reason -> optionally call tools -> respond in text.
- **Extensibility:** openclaw-style tool registry. Users register tools with scoped permissions; agent invokes them mid-meeting or after.

### In scope for prototype
- Bot joins a Google Meet.
- Live diarized transcript captured (streaming).
- **Chat box as primary command channel**: users direct the agent via typed messages (`@agent ...`).
- Reactive Q&A: when addressed (chat or voice), the agent answers using transcript + memory + tools, replying in text.
- Cross-meeting memory: persist and recall context from prior meetings.
- Pluggable tool interface with a couple of example tools + a permission model.
- Post-meeting notes: summary, decisions, action items.

### Stretch (explicitly out unless time allows)
- Voice directions to the agent (needs wake-word / addressing detection on top of STT).
- Proactive / unprompted action (the gating loop).
- Screen/slide visual understanding.
- Multiple distinct role-agents running concurrently.
- Voice (TTS) output — deferred to a later prototype.

## Feasibility & latency (is this realistically possible?)

Yes — real-time meeting bots already run in production. The constraint is latency, and it drives the architecture choice.

**Two ways to get audio into the model:**
- **(A) Cascaded** — `audio -> streaming STT -> text -> LLM -> text`. Mature, cheap, inspectable, and tool-calling works cleanly (all text). Latency ≈ STT partials (~200-400ms) + LLM (~0.5-2s).
- **(B) Audio-native / realtime speech models** (GPT Realtime, Gemini Live) — audio straight into the model. Sub-second latency, better turn/pause detection. But less mature for heavy tool use, harder to control/guardrail, pricier, harder to inspect.

**Realistic reactive answer latency (cascaded): ~2-4s** — natural for a text agent. Proactive interjection is gated more by pause/turn detection than raw speed.

**Decision for the prototype: cascaded (A).** We're text-only and tool-heavy — cascaded's sweet spot, fully loggable. Audio-native (B) becomes the right bet later for the **voice/TTS** version (human-like turn-taking). Cost/latency lever: the "should I act?" gate runs on **utterance boundaries**, not every token.

## Perception pipeline: streaming, not batch (design guardrail)

Proactivity does **not** need its own separate recording/STT pipeline. It needs a **streaming** one — which the prototype already requires for reactive Q&A.

- **Passive notetaker** can transcribe in **batch** (record whole call, transcribe after). Latency irrelevant.
- **Any in-meeting interaction** (reactive *or* proactive) needs **continuous audio capture + streaming STT + diarization** so the agent reasons on an up-to-the-second transcript. Reactive answering already forces this.
- **Proactivity reuses the same pipeline** and adds only a software **decision layer** (the gate + agent loop): incremental transcript -> "does this warrant an action?" -> pick tool (incl. `post_message`) -> permission check -> execute. The hard parts are the gating policy and timing, not capture.

Guardrail: **build the prototype transcript as streaming, not batch**, so proactivity is a later add-on (a decision loop) rather than a pipeline rewrite. The pipeline itself belongs in the tech plan regardless of proactivity; proactive action stays a stretch goal.

## Hero demo (proposed default — confirm or change)

A single recorded flow that shows the magic:
1. In meeting A, decisions get made; agent takes notes and stores memory.
2. In a later meeting B, someone asks "what did we decide about X last week?" — agent answers correctly from memory, in chat.
3. Someone asks the agent to run a user-provided tool (e.g. "create a ticket for that action item") — agent invokes the registered tool with permission and confirms.

This demonstrates memory (the moat), reactive assist, and extensibility (the platform bet) in one shot.

## Explicitly deferred to the next planning pass
- How the bot joins Google Meet and captures audio/transcript (e.g. headless-browser bot vs. media API) — real constraint: Meet has no official first-party bot API.
- Speech-to-text choice and diarization approach.
- LLM/agent-loop framework and the tool/permission schema.
- Memory store (vector DB / structured store) design.
- Overall service architecture and deployment.

## Open question for confirmation
- Is the proposed hero demo the right one, or do you want the prototype centered on proactive chime-in instead of memory+tools? (Changes what we prioritize.)
