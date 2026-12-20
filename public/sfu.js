'use strict';
/**
 * SFU transport — NOT BUILT YET. This file is the seam, not an implementation.
 *
 * Mesh (transport.js) makes every guest a separate peer connection from the host, so the
 * host uploads one full copy of the film per guest. That stops being sane around 4 guests.
 * Above that the film goes up once, to a media server, which fans it out:
 *
 *   host --(1 upload)--> SFU --(1 download each)--> guests
 *
 * LiveKit is the shortest path: it has a free cloud tier (5,000 WebRTC participant minutes
 * and 50 GB downstream a month as of Dec 2026, hard-capped) and a browser SDK. Self-hosting
 * it on a small VPS is also possible if you would rather not depend on their quota.
 *
 * To swap it in, implement the same two functions that transport.js exports and load this
 * file instead. Nothing in host.js / guest.js changes:
 *
 *   Transport.hostMesh({ send, iceServers, onPeerState, onStats }) -> {
 *     setStream(mediaStream)      // publish the film once
 *     addPeer(guestId)            // let that guest subscribe
 *     removePeer(guestId)
 *     signal(from, type, data)    // ignored by an SFU: the SDK talks to the server itself
 *     peerIds()
 *     close()
 *   }
 *
 *   Transport.guestMesh({ send, iceServers, onState, onStats, onStream, onEnd }) -> {
 *     offer(sdp)  // an SFU guest joins the room and subscribes instead
 *     ice(candidate)
 *     bye()
 *     close()
 *   }
 *
 * What changes for real, and why it is not a five minute job:
 *   - the host needs a token from the server for each guest (LiveKit signs a JWT server-side)
 *   - the host publishes one track; the SFU re-encodes or forwards per subscriber
 *   - playback is a remote track from the SDK, not an RTCPeerConnection you built
 *   - room lifecycle moves to the SFU (rooms survive a host reload)
 */
window.SfuTransport = null;
