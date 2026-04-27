require("dotenv").config();
const express = require("express");
const cors = require("cors");
const path = require("path");
const https = require("https");
const sharp = require("sharp");
const jsQR = require("jsqr");
const Razorpay = require("razorpay");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

// ── Middleware ────────────────────────────────────────────────────────────────
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

// Request logging
app.use((req, res, next) => {
    console.log(`[${new Date().toISOString()}] ${req.method} ${req.path} from ${req.ip}`);
    next();
});

// Serve static files (checkout.html)
app.use(express.static(path.join(__dirname, "public")));

// ── Razorpay Instance ────────────────────────────────────────────────────────
// Mock Razorpay if credentials are not set (for development)
const USE_MOCK = !process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID.includes('test');

const razorpay = USE_MOCK ? {
    orders: {
        create: async (options) => ({
            id: `order_${Date.now()}`,
            amount: options.amount,
            currency: options.currency,
            receipt: options.receipt,
            status: 'created',
        })
    },
    payments: {
        fetch: async (id) => ({ id, amount: 100, status: 'captured' }),
        refund: async (id) => ({ id, status: 'processed' })
    }
} : new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
});

// In-memory store for verified payments (use a real DB in production)
const verifiedPayments = {};

// ── Health Check ─────────────────────────────────────────────────────────────
app.get("/", (_req, res) => {
    res.json({ status: "ok", message: "Razorpay Backend is running" });
});

// ── GET Razorpay Key (for Flutter client) ────────────────────────────────────
app.get("/api/get-razorpay-key", (_req, res) => {
    res.json({ key: process.env.RAZORPAY_KEY_ID });
});

// ── GET Merchant VPA (for Flutter QR code generation) ────────────────────────
app.get("/api/get-vpa", (_req, res) => {
    res.json({ vpa: process.env.RAZORPAY_VPA || "" });
});

// ── POST Create Order ────────────────────────────────────────────────────────
// Body: { amount (in rupees), currency?, receipt?, notes? }
app.post("/api/create-order", async (req, res) => {
    let responseSent = false;
    
    try {
        console.log("Create Order request received:", req.body);
        
        const { amount, currency = "INR", receipt, notes } = req.body;

        if (!amount || amount <= 0) {
            responseSent = true;
            return res.status(400).json({ error: "Invalid amount" });
        }

        const options = {
            amount: Math.round(amount * 100), // Razorpay expects paise
            currency,
            receipt: receipt || `receipt_${Date.now()}`,
            notes: notes || {},
        };

        console.log("Creating order with options:", options);
        const order = await razorpay.orders.create(options);
        console.log("Order created successfully:", order.id);

        responseSent = true;
        res.json({
            success: true,
            order: {
                id: order.id,
                amount: order.amount,
                currency: order.currency,
                receipt: order.receipt,
                status: order.status,
            },
        });
    } catch (err) {
        console.error("Create Order Error:", err.message || err);
        
        if (!responseSent) {
            responseSent = true;
            res.status(500).json({ 
                success: false,
                error: err.message || "Internal server error" 
            });
        }
    }
    
    if (!responseSent) {
        console.error("Response not sent for create-order request!");
        try {
            res.status(500).json({ error: "Internal server error" });
        } catch (e) {
            console.error("Failed to send error response:", e);
        }
    }
});

// ── POST Verify Payment ──────────────────────────────────────────────────────
// Body: { razorpay_order_id, razorpay_payment_id, razorpay_signature }
app.post("/api/verify-payment", (req, res) => {
    try {
        const { razorpay_order_id, razorpay_payment_id, razorpay_signature } =
            req.body;

        if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
            return res.status(400).json({ error: "Missing payment details" });
        }

        // Generate expected signature
        const expectedSignature = crypto
            .createHmac("sha256", process.env.RAZORPAY_KEY_SECRET)
            .update(`${razorpay_order_id}|${razorpay_payment_id}`)
            .digest("hex");

        const isValid = expectedSignature === razorpay_signature;

        if (isValid) {
            // Store verified payment so Flutter can poll for it
            verifiedPayments[razorpay_order_id] = {
                payment_id: razorpay_payment_id,
                verified: true,
                timestamp: Date.now(),
            };

            res.json({
                success: true,
                message: "Payment verified successfully",
                payment_id: razorpay_payment_id,
                order_id: razorpay_order_id,
            });
        } else {
            res.status(400).json({
                success: false,
                message: "Payment verification failed — signature mismatch",
            });
        }
    } catch (err) {
        console.error("Verify Payment Error:", err);
        res.status(500).json({ error: err.message });
    }
});

// ── GET Order Status (Flutter polls this) ────────────────────────────────────
// The Flutter app polls this endpoint after opening the browser checkout
app.get("/api/order-status/:orderId", (req, res) => {
    const { orderId } = req.params;
    const record = verifiedPayments[orderId];

    if (record && record.verified) {
        res.json({
            success: true,
            verified: true,
            payment_id: record.payment_id,
        });
    } else {
        res.json({ success: true, verified: false });
    }
});

// ── POST Fetch Payment Details ───────────────────────────────────────────────
// Body: { payment_id }
app.post("/api/payment-details", async (req, res) => {
    try {
        const { payment_id } = req.body;

        if (!payment_id) {
            return res.status(400).json({ error: "Missing payment_id" });
        }

        const payment = await razorpay.payments.fetch(payment_id);
        res.json({ success: true, payment });
    } catch (err) {
        console.error("Fetch Payment Error:", err);
        res.status(500).json({ error: err.message });
    }
});

// ── POST Refund Payment ──────────────────────────────────────────────────────
// Body: { payment_id, amount? (partial refund in rupees) }
app.post("/api/refund", async (req, res) => {
    try {
        const { payment_id, amount } = req.body;

        if (!payment_id) {
            return res.status(400).json({ error: "Missing payment_id" });
        }

        const refundOptions = {};
        if (amount) {
            refundOptions.amount = Math.round(amount * 100); // paise
        }

        const refund = await razorpay.payments.refund(payment_id, refundOptions);
        res.json({ success: true, refund });
    } catch (err) {
        console.error("Refund Error:", err);
        res.status(500).json({ error: err.message });
    }
});

// ── Global Error Handler ──────────────────────────────────────────────────────
// ── Razorpay QR Code API helpers ─────────────────────────────────────────────
const RZP_BASE = "https://api.razorpay.com/v1";
const RZP_AUTH = "Basic " + Buffer.from(
    `${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`
).toString("base64");

function rzpRequest(method, urlPath, body) {
    return new Promise((resolve, reject) => {
        const url = new URL(RZP_BASE + urlPath);
        const options = {
            hostname: url.hostname,
            path: url.pathname,
            method,
            headers: {
                "Authorization": RZP_AUTH,
                "Content-Type": "application/json",
            },
        };
        const req = https.request(options, (res) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => {
                try {
                    resolve(JSON.parse(data));
                } catch {
                    reject(new Error(`Razorpay response parse error: ${data}`));
                }
            });
        });
        req.on("error", reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

function downloadBuffer(imageUrl) {
    return new Promise((resolve, reject) => {
        https.get(imageUrl, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                return downloadBuffer(res.headers.location).then(resolve).catch(reject);
            }
            const chunks = [];
            res.on("data", (chunk) => chunks.push(chunk));
            res.on("end", () => resolve(Buffer.concat(chunks)));
            res.on("error", reject);
        }).on("error", reject);
    });
}

// ── POST Create Razorpay QR Code ────────────────────────────────────────────
app.post("/api/create-qr", async (req, res) => {
    try {
        const { amount, name, description } = req.body;

        if (!amount || amount <= 0) {
            return res.status(400).json({ error: "Invalid amount" });
        }

        console.log(`Creating Razorpay QR: Rs.${amount} for "${name || "Payment"}"`);

        const qr = await rzpRequest("POST", "/payments/qr_codes", {
            type: "upi_qr",
            name: name || "Payment",
            usage: "single_use",
            fixed_amount: true,
            payment_amount: Math.round(amount * 100),
            description: description || `Payment of Rs.${amount}`,
        });

        if (qr.error) {
            console.error("Razorpay QR error:", qr.error);
            return res.status(500).json({ success: false, error: qr.error.description });
        }

        console.log(`QR created: ${qr.id}, image_url: ${qr.image_url}`);

        // Download image and decode the QR data string from it
        let qrDataString = "";
        if (qr.image_url) {
            const raw = await downloadBuffer(qr.image_url);
            const { data, info } = await sharp(raw)
                .ensureAlpha()
                .raw()
                .toBuffer({ resolveWithObject: true });
            const decoded = jsQR(new Uint8ClampedArray(data.buffer), info.width, info.height);
            if (decoded) {
                qrDataString = decoded.data;
                console.log(`QR decoded: ${qrDataString}`);
            } else {
                console.error("Failed to decode QR from Razorpay image");
            }
        }

        res.json({
            success: true,
            qr_id: qr.id,
            qr_data: qrDataString,
        });
    } catch (err) {
        console.error("Create QR Error:", err.message || err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── GET QR Payment Status (Flutter polls this) ──────────────────────────────
app.get("/api/qr-status/:qrId", async (req, res) => {
    try {
        const qr = await rzpRequest("GET", `/payments/qr_codes/${req.params.qrId}`);

        if (qr.error) {
            return res.status(500).json({ success: false, error: qr.error.description });
        }

        const paid = qr.status === "closed" && (qr.payments_amount_received || 0) > 0;

        res.json({
            success: true,
            paid,
            status: qr.status,
            payments_count: qr.payments_count_received || 0,
        });
    } catch (err) {
        console.error("QR Status Error:", err.message || err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ── Global Error Handler ──────────────────────────────────────────────────────
app.use((err, req, res, next) => {
    console.error("Unhandled error:", err);
    if (!res.headersSent) {
        res.status(500).json({
            success: false,
            error: err.message || "Internal server error"
        });
    }
});

// ── Start Server ─────────────────────────────────────────────────────────────
app.listen(PORT, "0.0.0.0", () => {
    console.log(`🚀 Razorpay backend running on http://0.0.0.0:${PORT}`);
    console.log(
        `   Key ID loaded: ${process.env.RAZORPAY_KEY_ID ? "✅" : "❌ MISSING"}`
    );
    console.log(
        `   Key Secret loaded: ${process.env.RAZORPAY_KEY_SECRET ? "✅" : "❌ MISSING"}`
    );
    console.log(`   Checkout page: http://localhost:${PORT}/checkout.html`);
});
