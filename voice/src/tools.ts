// Function-calling tools the LLM can use. API tools proxy to the Node API; transfer/end act on the call.
export interface ToolDef {
  type: "function";
  function: { name: string; description: string; parameters: { type: "object"; properties: Record<string, unknown>; required: string[] } };
}

const def = (name: string, description: string, properties: Record<string, unknown> = {}, required: string[] = []): ToolDef => ({
  type: "function",
  function: { name, description, parameters: { type: "object", properties, required } },
});

const str = (description?: string) => (description ? { type: "string", description } : { type: "string" });

export const TOOLS = {
  get_available_slots: def(
    "get_available_slots",
    "Check open appointment slots in the clinic's live database for a given date and/or part of day (or upcoming days if omitted). ALWAYS call this first before offering any times. Never invent times.",
    {
      date: str("Day in YYYY-MM-DD (clinic local). Omit to check upcoming days."),
      partOfDay: {
        type: "string",
        enum: ["morning", "afternoon", "evening", "any"],
        description: "Filter by morning (before 12 PM), afternoon (12 PM-5 PM), evening (5 PM+), or any.",
      },
    },
  ),
  book_slot: def(
    "book_slot",
    "Book an appointment into a specific slot_id from get_available_slots ONLY after reading the date and time back to the patient and receiving a clear yes.",
    {
      slot_id: str("Exact slot_id returned by get_available_slots or alternatives."),
      patient_name: str("Caller's full name (or first name)."),
      phone: str("Caller's 10-digit phone number if different from caller ID or spoken aloud."),
      reason: str("Short reason for visit, e.g. 'cleaning', 'tooth pain', 'check-up'."),
      smsConsent: { type: "boolean", description: "True if caller agreed to text appointment reminders." },
      callConsent: { type: "boolean", description: "True if caller agreed to automated follow-up calls." },
      insurance: str("Insurance carrier / plan if the caller mentioned it."),
    },
    ["slot_id", "patient_name"],
  ),
  verify_caller: def("verify_caller",
    "Identity check. Required before you share, confirm, change or cancel any existing appointment. Pass the first name, and the date of birth (YYYY-MM-DD) or last name if the tool asks for it.",
    { firstName: str(), lastName: str(), dateOfBirth: str("YYYY-MM-DD") }, ["firstName"]),
  find_my_appointments: def("find_my_appointments", "List the verified caller's upcoming appointments. Only works after verify_caller returned verified true."),
  save_date_of_birth: def("save_date_of_birth", "After verify_caller returned askDobForRecords true, ask for their date of birth and save it here.",
    { dateOfBirth: str("YYYY-MM-DD") }, ["dateOfBirth"]),
  opt_out_calls: def("opt_out_calls", "The person asked not to be called again (e.g. 'stop calling me', 'take me off your list'). Call this, confirm, and end politely."),
  reschedule_appointment: def("reschedule_appointment", "Move one of the caller's appointments (from find_my_appointments) to a new slot_id from get_available_slots.",
    { appointmentId: str(), slot_id: str("Exact slot_id returned by get_available_slots.") }, ["appointmentId", "slot_id"]),
  cancel_appointment: def("cancel_appointment", "Cancel one of the caller's appointments after they confirmed. Offer to reschedule first.", { appointmentId: str() }, ["appointmentId"]),
  confirm_appointment: def("confirm_appointment", "Mark the caller's appointment as confirmed when they say they will be there.", { appointmentId: str() }, ["appointmentId"]),
  save_inquiry: def("save_inquiry", "Save a sales inquiry or callback request so the clinic team follows up.", {
    name: str("Caller's name."),
    interest: str("What they want, briefly, e.g. 'Invisalign price', 'accepts Cigna?', 'call back about bill'."),
    callbackPhone: str("Only if different from the number they are calling from."),
  }, ["interest"]),
  save_feedback: def("save_feedback", "Save the patient's rating (1-5) and comment about their visit.",
    { rating: { type: "integer", minimum: 1, maximum: 5 }, comment: str() }),
  save_patient_note: def("save_patient_note", "Save non-medical scheduling preferences, insurance, or follow-up notes shared by the caller so future calls remember them.", {
    note: str("Short note or follow-up detail, e.g. 'prefers Dr. Lopez', 'wants financing info'."),
    preferredTime: str("Caller's time/day preference if stated, e.g. 'Friday afternoons'."),
    insurance: str("Insurance carrier/plan mentioned by caller, e.g. 'Cigna PPO'."),
  }),
  transfer_to_staff: def("transfer_to_staff", "Transfer the caller to a human at the clinic. Tell the caller you're transferring them first.", { reason: str() }),
  end_call: def("end_call", "Hang up after you have said goodbye."),
} as const;

export type ToolName = keyof typeof TOOLS;

/** Tools that just proxy to the API's /internal/tools/:name */
export const API_TOOLS = new Set<ToolName>([
  "get_available_slots", "book_slot", "verify_caller", "find_my_appointments", "save_date_of_birth",
  "reschedule_appointment", "cancel_appointment", "confirm_appointment", "save_inquiry", "save_feedback", "save_patient_note", "opt_out_calls",
]);

export function toolsFor(purpose: string, canTransfer: boolean): ToolDef[] {
  const common: ToolName[] = ["get_available_slots", "book_slot", "save_patient_note", "opt_out_calls", "end_call"];
  let extra: ToolName[];
  if (purpose === "RECEPTION") {
    extra = ["verify_caller", "find_my_appointments", "save_date_of_birth", "reschedule_appointment", "cancel_appointment", "confirm_appointment", "save_inquiry"];
    if (canTransfer) extra.push("transfer_to_staff");
  } else if (purpose === "FEEDBACK") {
    extra = ["save_feedback", "save_inquiry"];
  } else {
    extra = ["save_inquiry"];
  }
  return [...common, ...extra].map((n) => TOOLS[n]);
}
