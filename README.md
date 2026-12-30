# Kiro

Kiro's own agent in Pi Roam's chat, through `kiro-cli acp`. Pi Roam is the screen: Kiro does the work with its own tools,
rules and sign-in, and Pi's agent takes no part in those chats.

## Set up

1. Sign in with `kiro-cli login` in a terminal.
2. In a project's Settings, choose **+ New**, then **Kiro**.
3. In Kiro's settings, list the folders it may start in. The list is empty at first, and Kiro starts nowhere else.
4. Start a session in one of those folders and pick a Kiro model. Its name shows its credit rate.

## What it keeps to

- **Asks first.** Kiro's own default is to act without asking ("Autopilot"). Before every message this is turned off, and
  if Kiro doesn't confirm it, nothing is sent. Kiro still decides which actions need a question. Answers count once: none
  is saved in Kiro's settings.
- **Sends a message once.** Each message is recorded before it goes to Kiro. If Kiro or Pi Roam stops in the middle, it is
  not sent again: check what Kiro did, then write a new message.
- **Sends only the chat.** Kiro gets a person's new messages. It doesn't get what was said to another model, Pi Roam's
  instructions, or its requests for summaries.
- **This device and the main chat only.** No other machines, and no Kiro subagents.
- The folder list limits where Kiro starts, not what it can reach from there.

## How it works

| File | Job |
| --- | --- |
| `kiro/rpc.ts` | JSON-RPC over the program's stdin and stdout |
| `kiro/session.ts` | One Kiro session: started or restored, set to ask, prompted |
| `kiro/chat.ts` | The turn under way: text, steps and questions, in order |
| `to-send.ts` | Which messages go to Kiro |
| `answer.ts` | A turn as a model's answer in Pi Roam's stream |
| `step-tool.ts` | The tool that shows an action and asks its question |
| `worker.ts` | Ties these to a session |
| `server.ts`, `store.ts` | Settings, models, the folder check and the record of sent messages |
| `web.tsx` | Settings and the question's form |

Pi Roam lets a plugin ask people only from inside a tool call. So when Kiro acts, the answer pauses with a call of
`kiro_step`, which waits for the action and asks Kiro's question if there is one. Each question gets a step of its own:
Pi Roam keeps one question per call, so a second one would get the first one's answer.

## Develop

Needs Node 26.15.1 or newer; Pi Roam brings its own.

```sh
npm install --ignore-scripts
npm run format
npm run check
npm test           # against a stand-in for kiro-cli: needs no Kiro account
npm run test:page  # needs Chrome or Chromium
```
