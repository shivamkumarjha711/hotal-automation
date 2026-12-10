# Azzurro Hotel Day Runner

A dependency-free Node.js program that watches the hotel event feed and handles room assignments, cleaning, repairs, guest replies, and manager notices.

## Requirements

- Node.js 18 or newer
- A hotel API key

## Setup

1. Copy `.env.example` to `.env`.
2. Put your private API key in `.env` as `HOTEL_API_KEY=...`. Do not share or commit `.env`.
3. Start the final day in the challenge page.
4. Run this command from the project directory:

   ```sh
   node hotel-runner.mjs --fresh --wait
   ```

`--fresh` clears only the runner's local checkpoint. `--wait` polls until the challenge page starts the active day. The runner then stays connected until the hotel day ends at 22:00.

## What it does

- Reads booking and event data; checks rooms before assigning them.
- Enforces room size, step-free floor 1, and room preferences stated in comments.
- Starts up to two cleaning tasks for unoccupied dirty rooms.
- Replies once per message and escalates refund requests and safety concerns.
- Queues repair work for the single repair person.
- Handles clear room-move instructions in manager notices.
- Retries temporary API failures and saves a local checkpoint in `.hotel-state.json`.

The program does not promise refunds. Its logs are intended to help explain the run during the interview.
