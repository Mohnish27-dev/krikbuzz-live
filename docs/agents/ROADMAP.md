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

- [ ] Store last processed sequence number
- [ ] Detect connection loss
- [ ] Reconnect using `since`
- [ ] Buffer incoming deliveries during replay
- [ ] Fetch missed deliveries
- [ ] Replay in ascending order
- [ ] Remove duplicate events
- [ ] Resume live broadcasting
- [ ] Recover any sequence gaps

## Phase 3.3: Prediction engine

- [ ] Three prediction buckets
- [ ] Next-over prediction window
- [ ] Server-side locking
- [ ] One prediction per fan per over
- [ ] Database uniqueness constraint
- [ ] Concurrent request protection
- [ ] Over completion detection
- [ ] Automatic points calculation
- [ ] Prevention of double scoring

## Phase 3.4: Live leaderboard

APIs: `POST /api/matches/:id/predictions`, `GET /api/matches/:id/leaderboard`

- [ ] Total points calculation
- [ ] User rankings
- [ ] Tie-handling rules
- [ ] Current-user position
- [ ] Live leaderboard updates
- [ ] Prediction history

## Phase 3.5: Redis integration (groundwork for G1)

- [ ] Redis connection
- [ ] Publisher and subscriber configuration
- [ ] Match-specific channels
- [ ] Cross-instance broadcasting
- [ ] Verify two WebSocket instances if core functionality is stable

## Phase 3.6: Frontend integration

- [ ] Live scoreboard updates
- [ ] Animated score changes
- [ ] Live delivery timeline
- [ ] Connection status
- [ ] Prediction cards
- [ ] Prediction lock status
- [ ] Leaderboard interface

## Testing

- [ ] Connect 50 simultaneous WebSocket clients
- [ ] Check missed deliveries
- [ ] Check duplicate deliveries
- [ ] Check incorrect ordering
- [ ] Measure delivery latency
- [ ] Test simultaneous prediction submissions
- [ ] Test reconnection during live broadcasting
