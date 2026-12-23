# Hackathon guidelines

Transcribed from the organiser's page. The contract is used by their automated tests, so it wins over any other document here.

## Overview

A real-time cricket match centre for phones. The score must update in under a second for everyone, a fan who loses network must catch up without missing a ball, and the app should feel alive with commentary, predictions and chat.

## Expected architecture

- Mobile-first web client with a live scoreboard, ball-by-ball feed, predictions, leaderboard, fan chat and "Ask the match".
- API (auth, matches, predictions, chat, ask) and a WebSocket hub that sends every ball to every connected fan.
- A ball simulator that drives an always-live match with id `demo`: at least one ball every 3 seconds, looping forever.
- Persistent storage for users, balls, predictions and chat. An LLM for commentary, Q&A and moderation.
- Any tech stack. Redis for pub/sub when scaling out.

## Required contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{email,password,name}` and `POST /api/auth/login` `{email,password}` → `{ "token": "...", "user": {...} }`. Bearer token auth.
- `GET /api/matches`; `GET /api/matches/:id/balls?since=<seq>` → `{ "balls": [...] }`, every ball after `seq`.
- WebSocket at `/ws?matchId=<id>&since=<seq>`; every ball is a JSON message with `"type": "ball"` and an increasing integer `"seq"`.
- `POST /api/matches/:id/predictions` `{innings, over, bucket}` with bucket `0-5`, `6-10` or `11+`.
- `GET /api/matches/:id/leaderboard`; `POST /api/matches/:id/chat` `{text}`; `POST /api/matches/:id/ask` `{question}` → `{ "answer": "..." }`.
- `POST /api/matches/:id/simulate` is admin only.

## Mandatory

- **M1 Auth and roles:** sign up and log in; roles fan and admin enforced on the server.
- **M2 Live feed:** every delivery stored with a sequence number; scoreboard with runs, wickets, overs (legal balls only) and run rate, correct to the ball.
- **M3 Realtime:** WebSocket fan-out to every fan of a match within 1 second; a reconnecting client sends its last `seq` and gets every missed ball, in order, before live ones.
- **M4 Predictions:** before each over, fans predict the runs bucket for the next over. Locked when the over starts, one prediction per fan per over, scored after the over (10 for the right bucket, 3 for the next one), live leaderboard.
- **M5 Fan chat:** realtime chat per match, a rate limit (5 messages per 10 seconds), and AI moderation that blocks abuse (HTTP 422).
- **M6 AI:** (a) one line of AI commentary for every ball, generated from the ball data only and never blocking the live feed; (b) "Ask the match" answers questions from stored data, never inventing a number, and refusing what the data can't answer.
- **M7 Product quality:** responsive mobile UI, loading, empty and error states, keyboard and screen-reader basics.

## Good to have

- **G1:** scale the WebSocket hub across 2 instances with Redis pub/sub.
- **G2:** an AI innings summary with 3 highlights when an innings ends.

## Bonus

Push notifications for wickets. A PWA that works offline for the scorecard. Voice "Ask the match".

## Evaluation

| Area                        | What they look for                                                                               | Points |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ------ |
| Auth and roles              | Secure auth, roles on the server                                                                 | 10     |
| Live feed and data model    | Sequenced balls, replay, correct scorecard                                                       | 12     |
| Realtime                    | Their test: 50 clients on the live link, every ball to every client within 1 s; reconnect replay | 20     |
| Predictions and leaderboard | Locking, scoring, no double predictions                                                          | 15     |
| Fan chat                    | Realtime, rate limit, AI moderation                                                              | 10     |
| AI features                 | Grounded commentary and answers, guardrails                                                      | 18     |
| Engineering                 | Contract tests, unit tests, docs, commits, UX                                                    | 15     |
| Bonus                       | Any bonus feature, working live                                                                  | +30    |

The walkthrough will ask how a reconnecting fan gets missed balls, how the AI is stopped from inventing stats, and what breaks first at 100,000 fans.
