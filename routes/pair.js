const { 
    giftedId,
    removeFile,
    generateRandomCode
} = require('../gift');
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
let router = express.Router();
const pino = require("pino");
const { sendButtons } = require('gifted-btns');
const {
    default: giftedConnect,
    useMultiFileAuthState,
    delay,
    downloadContentFromMessage, 
    generateWAMessageFromContent,
    normalizeMessageContent,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    Browsers,
    DisconnectReason
} = require("@whiskeysockets/baileys");

const sessionDir = path.join(__dirname, "session");
const SESSION_PREFIX = 'JEXPLOIT-BOT:~';

// In-memory store so the web page can show the session ID after the user links.
// Keyed by a long random token (NOT the short folder id) so nobody can guess it.
// Entries are single-use-ish and auto-expire.
const pending = new Map();
const PENDING_TTL = 10 * 60 * 1000;

function setPending(token, data) {
    const prev = pending.get(token);
    if (prev?.timer) clearTimeout(prev.timer);
    const timer = setTimeout(() => pending.delete(token), PENDING_TTL);
    timer.unref?.();
    pending.set(token, { ...prev, ...data, timer });
}

router.get('/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const entry = pending.get(String(req.query.token || ''));
    if (!entry) return res.status(404).json({ status: 'expired' });
    const { status, session, whatsappSent } = entry;
    res.json({ status, session, whatsappSent });
});

async function waitForValidCreds(credsPath, maxAttempts = 20, interval = 2000) {
    for (let i = 0; i < maxAttempts; i++) {
        if (fs.existsSync(credsPath)) {
            try {
                const data = fs.readFileSync(credsPath);
                if (data && data.length > 100) {
                    const jsonData = JSON.parse(data.toString());
                    if (jsonData.me && jsonData.me.id) {
                        console.log(`✅ Creds verified with identity: ${jsonData.me.id}`);
                        return data;
                    }
                }
            } catch (e) {}
        }
        await delay(interval);
    }
    return null;
}

router.get('/', async (req, res) => {
    const id = giftedId();
    const token = crypto.randomBytes(24).toString('hex');
    let num = req.query.number;
    let responseSent = false;
    let sessionCleanedUp = false;

    async function cleanUpSession() {
        if (!sessionCleanedUp) {
            try {
                await removeFile(path.join(sessionDir, id));
            } catch (cleanupError) {
                console.error("Cleanup error:", cleanupError);
            }
            sessionCleanedUp = true;
        }
    }

    async function GIFTED_PAIR_CODE() {
        const { version } = await fetchLatestBaileysVersion();
        console.log(version);
        
        const { state, saveCreds } = await useMultiFileAuthState(path.join(sessionDir, id));
        
        try {
            let Gifted = giftedConnect({
                version,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, pino({ level: "fatal" }).child({ level: "fatal" })),
                },
                printQRInTerminal: false,
                logger: pino({ level: "fatal" }).child({ level: "fatal" }),
                browser: Browsers.ubuntu("Edge"),
                syncFullHistory: false,
                generateHighQualityLinkPreview: true,
                shouldIgnoreJid: jid => !!jid?.endsWith('@g.us'),
                getMessage: async () => undefined,
                markOnlineOnConnect: true,
                connectTimeoutMs: 60000, 
                keepAliveIntervalMs: 30000
            });

            if (!Gifted.authState.creds.registered) {
                await delay(1500);
                num = num.replace(/[^0-9]/g, '');
                
                const code = await Gifted.requestPairingCode(num);
                const formattedCode = code?.match(/.{1,4}/g)?.join('-') || code;
                
                if (!responseSent && !res.headersSent) {
                    setPending(token, { status: 'waiting' });
                    res.json({ code: formattedCode, token });
                    responseSent = true;
                }
                
                console.log(`✅ Pairing code generated for ${num}: ${formattedCode}`);
            }

            Gifted.ev.on('creds.update', saveCreds);
            
            Gifted.ev.on("connection.update", async (s) => {
                const { connection, lastDisconnect } = s;

                if (connection === "open") {
                    console.log(`✅ Device connected successfully for ${num}`);
                    
                    const credsPath = path.join(sessionDir, id, "creds.json");
                    const validCreds = await waitForValidCreds(credsPath);
                    
                    if (!validCreds) {
                        console.error("❌ Failed to get valid creds with identity");
                        setPending(token, { status: 'failed' });
                        await cleanUpSession();
                        return;
                    }
                    
                    try {
                        // ========== ONLY BASE64 - NO COMPRESSION ==========
                        const b64data = validCreds.toString('base64');
                        // ===================================================
                        
                        const sessionString = SESSION_PREFIX + b64data;
                        // Make it visible on the web page right away
                        setPending(token, { status: 'connected', session: sessionString, whatsappSent: false });

                        await delay(1000); 

                        let sessionSent = false;
                        let sendAttempts = 0;
                        const maxSendAttempts = 5;

                        while (sendAttempts < maxSendAttempts && !sessionSent) {
                            try {
                                await sendButtons(Gifted, Gifted.user.id, {
                                    title: '',
                                    text: sessionString,
                                    buttons: [
                                        { 
                                            name: 'cta_copy', 
                                            buttonParamsJson: JSON.stringify({ 
                                                display_text: 'Copy Session', 
                                                copy_code: sessionString 
                                            }) 
                                        },
                                        {
                                            name: 'cta_url',
                                            buttonParamsJson: JSON.stringify({
                                                display_text: 'visit our site',
                                                url: 'https://xploitdevkevin-pairing-site.onrender.com/'
                                            })
                                        },
                                        {
                                            name: 'cta_url',
                                            buttonParamsJson: JSON.stringify({
                                                display_text: 'Join WaChannel',
                                                url: 'https://whatsapp.com/channel/0029Vb725SbIyPtOEG92nA04'
                                            })
                                        }
                                    ]
                                });
                                sessionSent = true;
                                setPending(token, { whatsappSent: true });
                                console.log(`✅ Session sent successfully to ${Gifted.user.id}`);
                            } catch (sendError) {
                                console.error("Send error:", sendError);
                                sendAttempts++;
                                if (sendAttempts < maxSendAttempts) {
                                    await delay(3000);
                                }
                            }
                        }

                        if (!sessionSent) {
                            console.error("❌ Failed to send session");
                            await cleanUpSession();
                            return;
                        }

                        await delay(2000);
                        await Gifted.ws.close();
                        
                    } catch (sessionError) {
                        console.error("Session processing error:", sessionError);
                    } finally {
                        await cleanUpSession();
                    }
                    
                } else if (connection === "close") {
                    const statusCode = lastDisconnect?.error?.output?.statusCode;
                    console.log(`Connection closed with status: ${statusCode}`);
                    
                    if (statusCode === 401 || statusCode === DisconnectReason.loggedOut) {
                        console.log("❌ Invalid pairing code or session expired");
                        setPending(token, { status: 'failed' });
                        if (!responseSent && !res.headersSent) {
                            res.status(401).json({ code: "Invalid pairing code or session expired" });
                            responseSent = true;
                        }
                        await cleanUpSession();
                    } else if (statusCode !== 401 && !sessionCleanedUp) {
                        console.log("🔄 Reconnecting...");
                        await delay(5000);
                        GIFTED_PAIR_CODE();
                    }
                }
            });

        } catch (err) {
            console.error("Main error:", err);
            if (!responseSent && !res.headersSent) {
                res.status(500).json({ code: "Service is Currently Unavailable" });
                responseSent = true;
            }
            await cleanUpSession();
        }
    }

    await GIFTED_PAIR_CODE();
});

module.exports = router;