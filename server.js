import express from "express";

const app = express();
app.use(express.json());

// Environment variables (set these in Render)
const {
  ZENDESK_SUBDOMAIN = "sysgrate-96708",
  SUNCO_APP_ID,
  SUNCO_KEY_ID,
  SUNCO_SECRET,
} = process.env;

const API_BASE_URL = "https://onrender.com";
const sessions = {};

const SERVICE_BUTTONS = [
  { key: "1", label: "Check-up & consultation", value: "consult" },
  { key: "2", label: "Cleaning & scaling", value: "cleaning" },
  { key: "3", label: "Dental filling", value: "filling" },
];

const CLINIC_BUTTONS = [
  { key: "1", label: "Tampines 601B", value: "tampines-601b" },
  { key: "2", label: "Tampines 1", value: "tampines-1" },
  { key: "3", label: "Bishan 501", value: "bishan-501" },
];

function getSession(conversationId) {
  if (!sessions[conversationId]) {
    sessions[conversationId] = {
      step: "ASK_MOBILE",
      params: { patient_mobile: null, service: null, clinic_id: null, date: null, slot_id: null },
      tempData: { dates: [], slots: [] },
    };
  }
  return sessions[conversationId];
}

function getUpcomingDates() {
  const days = [];
  const baseDate = new Date("2026-11-28T00:00:00Z");
  for (let i = 0; i < 5; i++) {
    const d = new Date(baseDate);
    d.setUTCDate(baseDate.getUTCDate() + i);
    const isoDate = d.toISOString().split("T")[0];
    const label = d.toLocaleDateString("en-GB", {
      weekday: "short", day: "numeric", month: "short", year: "numeric", timeZone: "UTC",
    });
    days.push({ key: String(i + 1), label, value: isoDate });
  }
  return days;
}

async function callListSlots({ clinic_id, date, service, patient_mobile }) {
  const url = new URL(`${API_BASE_URL}/clinics/${encodeURIComponent(clinic_id)}/slots`);
  url.searchParams.set("date", date);
  url.searchParams.set("service", service);
  url.searchParams.set("patient_mobile", patient_mobile);

  const res = await fetch(url.toString());
  if (!res.ok) throw new Error(`API Error ${res.status}: ${await res.text()}`);
  return res.json();
}

// Send message + Zendesk interactive buttons back to the user
async function sendZendeskReply(conversationId, text, buttons = []) {
  const endpoint = `https://${ZENDESK_SUBDOMAIN}://{SUNCO_APP_ID}/conversations/${conversationId}/messages`;
  const auth = Buffer.from(`${SUNCO_KEY_ID}:${SUNCO_SECRET}`).toString("base64");

  const content = { type: "text", text };
  if (buttons.length > 0) {
    content.actions = buttons.map((b) => ({
      type: "postback",
      text: b.title,
      payload: b.payload,
    }));
  }

  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      author: { type: "business" },
      content,
    }),
  });

  if (!response.ok) {
    console.error("Failed to send message to Zendesk:", await response.text());
  }
}

// Pass conversation to human Zendesk agent
async function passToHumanAgent(conversationId) {
  const endpoint = `https://${ZENDESK_SUBDOMAIN}://{SUNCO_APP_ID}/conversations/${conversationId}/passControl`;
  const auth = Buffer.from(`${SUNCO_KEY_ID}:${SUNCO_SECRET}`).toString("base64");

  await fetch(endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${auth}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ switchboardIntegration: "zd-agentWorkspace" }),
  });
}

// Flow state machine
async function processDialogue(conversationId, rawInput) {
  const session = getSession(conversationId);
  const input = (rawInput || "").trim();

  if (input === "HANDOVER") {
    await sendZendeskReply(conversationId, "Connecting you to our team now...");
    await passToHumanAgent(conversationId);
    delete sessions[conversationId];
    return;
  }

  switch (session.step) {
    case "ASK_MOBILE": {
      if (!/^\d{8,}$/.test(input)) {
        return sendZendeskReply(
          conversationId,
          "Before we start, what's your mobile number? I'll use it to find your details"
        );
      }
      session.params.patient_mobile = input;
      session.step = "ASK_SERVICE";
      return sendZendeskReply(
        conversationId,
        "Welcome back, test patient!\n\nWhich visit would you like to book?",
        SERVICE_BUTTONS.map((b) => ({ title: b.label, payload: b.value }))
      );
    }

    case "ASK_SERVICE": {
      const match = SERVICE_BUTTONS.find(
        (b) => b.value === input.toLowerCase() || b.label.toLowerCase() === input.toLowerCase() || b.key === input
      );
      if (!match) {
        return sendZendeskReply(
          conversationId,
          "Please select a visit option:",
          SERVICE_BUTTONS.map((b) => ({ title: b.label, payload: b.value }))
        );
      }
      session.params.service = match.value;
      session.step = "ASK_CLINIC";
      return sendZendeskReply(
        conversationId,
        "Where would you like to visit us?",
        CLINIC_BUTTONS.map((b) => ({ title: b.label, payload: b.value }))
      );
    }

    case "ASK_CLINIC": {
      const match = CLINIC_BUTTONS.find(
        (b) => b.value === input.toLowerCase() || b.label.toLowerCase() === input.toLowerCase() || b.key === input
      );
      if (!match) {
        return sendZendeskReply(
          conversationId,
          "Please choose a clinic location:",
          CLINIC_BUTTONS.map((b) => ({ title: b.label, payload: b.value }))
        );
      }
      session.params.clinic_id = match.value;
      session.tempData.dates = getUpcomingDates();
      session.step = "ASK_DATE";

      const dateText = session.tempData.dates.map((d) => `${d.key}. ${d.label}`).join("\n");
      return sendZendeskReply(
        conversationId,
        `Which day suits you?\n${dateText}`,
        session.tempData.dates.map((d) => ({ title: d.key, payload: d.value }))
      );
    }

    case "ASK_DATE": {
      const match = session.tempData.dates.find((d) => d.value === input || d.key === input);
      if (!match) {
        return sendZendeskReply(conversationId, "Please pick one of the date buttons (1–5).");
      }
      session.params.date = match.value;

      try {
        const data = await callListSlots(session.params);
        if (!data || !data.slot_text) throw new Error("No slot_text returned");

        session.tempData.slots = (data.slots || []).slice(0, 5);
        session.step = "ASK_SLOT";

        const slotBtns = session.tempData.slots.map((s, idx) => ({
          title: String(idx + 1),
          payload: s.id || data[`slot${idx + 1}_id`],
        }));
        slotBtns.push({ title: "None of these suit me.", payload: "WAITLIST" });

        return sendZendeskReply(conversationId, `Open times on that day:\n${data.slot_text}`, slotBtns);
      } catch (err) {
        console.error("List slots failed:", err.message);
        session.step = "ASK_DATE";
        return sendZendeskReply(
          conversationId,
          "Sorry, something went wrong. Please try again, or choose Talk to our team and we'll help you.",
          [{ title: "Talk to our team", payload: "HANDOVER" }]
        );
      }
    }

    case "ASK_SLOT": {
      if (input === "WAITLIST") {
        session.step = "DONE";
        delete sessions[conversationId];
        return sendZendeskReply(conversationId, "You've been added to our waitlist. Our team will reach out soon!");
      }
      session.params.slot_id = input;
      session.step = "DONE";
      delete sessions[conversationId];
      return sendZendeskReply(
        conversationId,
        `Your appointment slot (${input}) is selected! Thank you for booking with Zenaura Dental.`
      );
    }
  }
}

// Webhook endpoint receiving events from Zendesk
app.post("/webhook", async (req, res) => {
  res.sendStatus(200); // Acknowledge immediately to prevent Zendesk retries

  const events = req.body.events || [];
  for (const event of events) {
    // Handle button clicks (postbacks) or user text messages
    if (event.type === "conversation:message") {
      const authorType = event.payload?.message?.author?.type;
      if (authorType !== "user") continue; // Ignore bot's own messages

      const conversationId = event.payload.conversation.id;
      const content = event.payload.message.content;
      const userInput = content.payload || content.text || "";

      await processDialogue(conversationId, userInput);
    } else if (event.type === "conversation:postback") {
      const conversationId = event.payload.conversation.id;
      const payload = event.payload.postback.payload;
      await processDialogue(conversationId, payload);
    }
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Zendesk bot webhook running on port ${PORT}`));
