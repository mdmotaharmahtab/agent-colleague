# Project status: where we left off

**State on 2026-11-28: development is paused, and the code is ready to pick
up.** John works a real Google Meet call end to end when the meeting is a
recorded conversation played into the call. The next step is to prove the
same with people talking live. Everything below says what was measured, how,
and what remains. The numbers come from the project's run records of
14 to 20 September 2026; those records stay private because they hold
meeting codes and account details.

To run the demo yourself, follow [setup-and-demo.md](setup-and-demo.md). To
understand the code, read [developer-guide.md](developer-guide.md).

## The test meeting

Every demo result below uses one recording: 110 seconds of two colleagues,
Maya and Priya, talking through a budget (`tools/meeting-eval/fixtures/audio/`).
Google's Gemini text-to-speech voiced it from a written script. An AI listener
rated it 6 out of 10 for realism; the project owner listened and accepted it as
natural enough for the tests. It was built to be hard in the ways real
meetings are hard:

- they talk about other things (which meeting room to book);
- one cuts in mid-sentence to correct the other: "twenty a user, and...",
  "...per active user";
- they mention a cost for support and then decide to leave it out;
- they correct a price at the end: usage moves from 20 to 18.50 per user.

A correct run ends with a workbook of exactly three rows: base platform
120,000 a month, usage 18.50 per active user, implementation 45,000 one-off.

## What is proven

**John builds the right spreadsheet every time he gets into the call.** On the
default engine (OpenAI's GPT-Live listening, GPT-5.5 running the tools), the
one-command demo (`tools/meeting-eval/demo-run.mjs`, the script that drives
Chrome through a whole run) ran 33 times in a real Meet call.

| Outcome                                                   | Runs |
| --------------------------------------------------------- | ---- |
| John joined, listened, and the workbook was exactly right | 21   |
| John joined, listened, and the workbook was wrong         | 0    |
| The run stopped before John could listen                  | 12   |

The 21 workbooks were each opened and checked: three rows, 18.50 for usage,
no support row. The 12 stops break down as follows.

| Why the run stopped                                    | Runs | Status                                                                                                     |
| ------------------------------------------------------ | ---- | ---------------------------------------------------------------------------------------------------------- |
| The demo script's own tab handling, on its first night | 3    | Fixed (retries and a corrected order)                                                                      |
| A tab could not get into the call                      | 5    | 4 fixed (Meet's "continue without microphone" prompt is now answered); 1 left no detail and did not repeat |
| Meet was slow to create the meeting                    | 1    | Not fixed: the script waits a minute, then gives up                                                        |
| Meet moved the listening tab back to the waiting room  | 1    | Fixed: John notices and rejoins once                                                                       |
| The OpenAI account had no credit left                  | 2    | Not a code problem                                                                                         |

After the last code fix, 14 of the next 17 runs succeeded; the 3 failures
were the slow meeting creation and the empty account.

**Response times**, over the same 21 runs:

| Measured                                                               | Median | Range          |
| ---------------------------------------------------------------------- | ------ | -------------- |
| First chat reply after the first request                               | 8.7 s  | 4.5 to 36.3 s  |
| First saved row in chat after the last spoken request                  | 9.1 s  | 4.5 to 23.5 s  |
| The final "done" message after the last spoken request (includes Stop) | 32.2 s | 30.4 to 55.7 s |

**Speech-to-text was chosen on audio that went through Meet.** A 60-second
excerpt of a real four-person office meeting, from the AMI Meeting Corpus
(free to reuse with credit, under the Creative Commons CC BY 4.0 licence), was played into a Meet call and transcribed through the
extension by each provider. Word error rate is the share of words wrong, so
lower is better; domain terms is the share of the meeting's key terms heard
correctly.

| Provider   | Word error rate | Domain terms | Speaker labels                |
| ---------- | --------------- | ------------ | ----------------------------- |
| AssemblyAI | 19.7%           | 83%          | Usable                        |
| OpenAI     | 23.8%           | 83%          | None                          |
| Deepgram   | 30.0%           | 67%          | Numbered, but very fragmented |

These numbers support the choice for this prototype; they are not a general
ranking of the providers.

**The engine was chosen by comparing six setups** on the same meeting audio.
GPT-Live was the most consistent and the quickest to act, so it became the
default. Gemini Live is the alternative: it connects and talks, but in three
demo runs it never wrote all three rows (once it wrote two).

**A teammate can join under its own name.** On 20 September a second Chrome
window, signed in to its own Google account, asked to join the demo meeting.
The extension in the host's browser recognised the name and admitted it, and
the teammate listened and posted its own chat lines, including a saved row.
This ran on the Gemini engine, because the OpenAI account was out of credit.

## What is not proven yet

| Gap                          | Why it matters                                                               |
| ---------------------------- | ---------------------------------------------------------------------------- |
| Live mode in a real meeting  | Every proven run used the recording; live mode passes its tests only         |
| The dashboard's tool choices | You can pick tools per teammate, but every session still gets the same set   |
| A teammate's voice           | Teammate windows have no microphone, so teammates reply only in chat         |
| Systems other than Windows   | Teammate windows are managed with PowerShell; the rest is untested elsewhere |

Known small problems: the demo script does not retry when Meet is slow to create a
meeting, and teammate names lose accents ("Zoë" becomes "Zoe").

## What to do next, in order

1. **Prove live mode in a real meeting.** Follow step 8 of the setup guide
   with two or three people and the spending tools. Write down what John got
   right and wrong. This is the most important missing proof.
2. **Join meetings from the calendar,** so a teammate arrives without anyone
   pressing Start. Start from the dashboard's Teammates page and
   `helper/teammate-seats.mjs`.
3. **Apply the dashboard's tool choices** to each session, so a teammate only
   gets the tools chosen for it.
4. **More tools.** Jira tickets, documents and presentations are in John's
   tool list but not built; the developer guide's "Adding a tool" section shows
   the four places a tool is wired in.
5. **A voice for teammates,** and teammate windows on macOS and Linux.

The developer guide's "What comes next" table names the files to start from
for each item.
