# Day 3 roadmap

Real-time infrastructure, predictions and leaderboard. Targets M3 (20 marks) and M4 (15 marks). Tick an item only when the judge has evidence for it.

## Phase 3.1: WebSocket server

Endpoint: `/ws?matchId=demo&since=42`

- [x] Native WebSocket endpoint
- [x] Match-specific connections
- [x] Connected-client management
- [x] Real-time broadcasting
- [x] Connection cleanup
- [x] Ping-pong heartbeat
- [x] Automatic reconnection
- [x] Exponential backoff
- [x] Slow-client handling
- [x] Duplicate-event prevention

## Phase 3.2: Reliable missed-ball recovery

Reconnect → read last sequence → buffer live deliveries → fetch missed records → replay → flush buffer in order → resume live.

- [x] Store last processed sequence number
- [x] Detect connection loss
- [x] Reconnect using `since`
- [x] Buffer incoming deliveries during replay
- [x] Fetch missed deliveries
- [x] Replay in ascending order
- [x] Remove duplicate events
- [x] Resume live broadcasting
- [x] Recover any sequence gaps

## Phase 3.3: Prediction engine

- [x] Three prediction buckets
- [x] Next-over prediction window
- [x] Server-side locking
- [x] One prediction per fan per over
- [x] Database uniqueness constraint
- [x] Concurrent request protection
- [x] Over completion detection
- [x] Automatic points calculation
- [x] Prevention of double scoring

## Phase 3.4: Live leaderboard

APIs: `POST /api/matches/:id/predictions`, `GET /api/matches/:id/leaderboard`

- [x] Total points calculation
- [x] User rankings
- [x] Tie-handling rules
- [x] Current-user position
- [x] Live leaderboard updates
- [x] Prediction history

## Phase 3.5: Redis integration (groundwork for G1)

- [x] Redis connection
- [x] Publisher and subscriber configuration
- [x] Match-specific channels
- [x] Cross-instance broadcasting
- [x] Verify two WebSocket instances if core functionality is stable

## Phase 3.6: Frontend integration

- [x] Live scoreboard updates
- [x] Animated score changes
- [x] Live delivery timeline
- [x] Connection status
- [x] Prediction cards
- [x] Prediction lock status
- [x] Leaderboard interface

## Testing

- [ ] Connect 50 simultaneous WebSocket clients
- [ ] Check missed deliveries
- [ ] Check duplicate deliveries
- [ ] Check incorrect ordering
- [ ] Measure delivery latency
- [ ] Test simultaneous prediction submissions
- [ ] Test reconnection during live broadcasting

# Day 4 roadmap

Fan chat, AI commentary and Ask the match. Targets M5 (10 marks), M6 (18 marks) and G2. Phase 4.2 is built before 4.1, because chat moderation needs the AI service.

## Owner's decisions (2026-12-24)

- Gemini is the primary AI provider. The owner adds a second one behind a gateway, used when Gemini fails or is over its limit.
- When both are down, `ARCHITECTURE.md` applies: chat is moderated before it is stored, so it answers 503, and commentary jobs wait and are retried. No line is invented and no unchecked message is shown.
- Clear abuse on a local word list is refused with 422 without asking the AI.
- BullMQ is approved as a dependency. PostgreSQL `commentary_jobs` stays the source of truth. Without `REDIS_URL` the site still runs: commentary is off with a warning, and the chat limit is counted in PostgreSQL.
- Ask the match covers the whole current game. Partnership, required rate and previous over use the current innings.

## Phase 4.1: Fan chat

| Situation                              | Response            |
| -------------------------------------- | ------------------- |
| Valid message                          | Store and broadcast |
| More than five messages in ten seconds | 429                 |
| Abusive message                        | 422                 |
| Unauthenticated submission             | 401                 |

- [x] Match-specific chat room
- [x] Authenticated message submission
- [x] Persistent message history
- [x] WebSocket broadcasting
- [x] Message validation
- [x] Input sanitization
- [x] Redis rate limiting
- [x] AI abuse moderation
- [x] Chat error handling

## Phase 4.2: AI infrastructure

- [x] Gemini API integration
- [x] AI service abstraction
- [x] Structured responses
- [x] Prompt templates
- [x] Timeout handling
- [x] Retry mechanism
- [x] API usage tracking
- [x] Quota and cost monitoring
- [x] Provider failure handling

## Phase 4.3: AI commentary

New delivery → database commit → immediate WebSocket broadcast, and separately → queue → AI worker → validate → save → broadcast commentary. The live score keeps updating when the AI provider is slow or down.

- [x] Background job queue
- [x] BullMQ worker
- [x] One commentary result per delivery
- [x] Grounded commentary generation
- [x] Validation of generated content
- [x] Commentary persistence
- [x] Live commentary updates
- [x] Retry failed jobs
- [x] Prevent duplicate commentary

## Phase 4.4: Ask the match

Supported: highest run scorer, most wickets, sixes hit, required run rate, runs in the previous over, current partnership, highest strike rate.

- [x] User question processing
- [x] Intent identification
- [x] Supported-question validation
- [x] Predefined statistical queries
- [x] Database-grounded answers
- [x] Unsupported-question refusal
- [x] Protection against fabricated statistics
- [x] Prompt injection handling
- [x] Answer verification

## Phase 4.5: AI innings summary (G2)

- [x] Detect innings completion
- [x] Collect verified statistics
- [x] Generate exactly three highlights
- [x] Validate factual information
- [x] Display innings summary

# Day 5 roadmap

Premium frontend, product quality and bonus features. Targets M7 and the bonus. Done when the application is usable from signup through every mandatory feature on desktop and mobile.

## Owner's decisions (2026-12-25)

The owner asked for all four phases in one run, with the recommended choice wherever a decision came up. Each phase still gets its own commit. Choices made under that rule:

- The landing page is `/`. A match keeps its address, `/?match=demo`, and each screen adds `&screen=<name>`. No router dependency.
- Signing in stays a dialog, so a fan never leaves the live score.
- The phone keeps five bottom tabs. Commentary, Ask the match and Admin are in a second row.
- No new dependency: the service worker and Web Push are written by hand.

## Phase 5.1: Design system

- [x] Colour palette
- [x] Typography
- [x] Spacing system
- [x] Reusable components
- [x] Responsive layouts
- [x] Consistent icons
- [x] Dark theme
- [x] Animation system

## Phase 5.2: Complete application screens

- [x] Landing page: live match preview and entry
- [x] Login and signup: form validation and authentication
- [x] Match centre: live scoreboard and match status
- [x] Scorecard: complete batting and bowling statistics
- [x] Commentary: delivery-by-delivery timeline
- [x] Predictions: prediction cards and locking state
- [x] Leaderboard: rankings and personal performance
- [x] Fan chat: moderated live discussions
- [x] Ask the Match: AI conversation interface
- [x] Admin dashboard: simulator management

## Phase 5.3: Product experience

- [x] Live score animations
- [x] Wicket animations
- [x] Four and six celebrations
- [x] Loading skeletons
- [x] Empty states
- [x] Error states
- [x] Retry buttons
- [x] Offline indicator
- [x] Connection recovery indicator
- [x] Mobile bottom navigation
- [x] Keyboard navigation
- [x] Screen-reader support
- [x] Reduced-motion support

## Phase 5.4: Bonus features

Bonus 1, offline PWA scorecard:

- [x] Web app manifest
- [x] Service worker
- [x] Cached application assets
- [x] Last-known scorecard
- [x] Last-updated timestamp
- [x] Offline viewing

Bonus 2, voice Ask the Match:

- [x] Microphone input
- [x] Speech recognition where supported
- [x] Voice-to-text conversion
- [x] Spoken answers
- [x] Text fallback

Bonus 3, wicket push notifications:

- [x] Notification permission
- [x] Push subscription
- [x] Wicket event detection
- [x] Push notification delivery
- [x] User notification preferences
