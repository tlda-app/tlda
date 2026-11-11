// The most a daemon packs into one `jsonl-index` record. The daemon's broker
// link publishes a window of at most 128 KB (daemon/broker-transport.mjs
// PUBLISH_WINDOW_BYTES), sized for the slowest uplink measured; a record half
// that size always shares a window with others instead of needing one alone.
// On 2026-11-11 records of 153 entries and 144 KB, chunked by entry count
// only, filled windows the Mini's 45 KB/s uplink could not acknowledge in time.
export const SEARCH_INDEX_RECORD_BYTES = 64 * 1024
