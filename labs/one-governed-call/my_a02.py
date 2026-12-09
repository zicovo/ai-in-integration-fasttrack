# Your working copy for the lab "One governed call".
#
# The call, the tool definition and the loop are complete. Two parts are yours to write, and both
# are marked with YOUR TURN and a number: the answer schema and the checks. a02.py, next to this file, is the
# finished version; look at it only when you are stuck.

import json, os, requests

# The tool definition. It tells the model that a tool exists and how to call it. The description
# is written for the model, not for a developer.
TOOL = {
    "type": "function",
    "function": {
        "name": "get_meter_readings",
        "description": (
            "Return the meter readings for one Aquaflux connection "
            "over a period. Use it whenever a question is about "
            "consumption or a bill. "
            "Use the connection id exactly as given in the question."
        ),
        "parameters": {
            "type": "object",
            "properties": {
                "connection_id": {
                    "type": "string",
                    "description": "The Aquaflux connection id, digits only",
                },
                "from": {"type": "string", "format": "date"},
                "to": {"type": "string", "format": "date"},
            },
            "required": ["connection_id", "from", "to"],
            "additionalProperties": False,
        },
    },
}

# YOUR TURN 1: the shape the model's final answer must have.
# Add `confidence` as a number and `proposed_action` as a string that may take exactly three
# values of your choice, one of which means "do nothing". Every field must be listed in
# `required`, and extra fields stay forbidden.
ANSWER_SCHEMA = {
    "type": "object",
    "properties": {
        "explanation": {"type": "string"},
    },
    "required": ["explanation"],
    "additionalProperties": False,
}

GATEWAY = "https://models.aquaflux.internal:4000/v1/chat/completions"
HEADERS = {"Authorization": f"Bearer {os.environ['LAB_GATEWAY_KEY']}"}
INSTRUCTIONS = ("You explain water consumption to Aquaflux service desk "
                "staff. Use the tool for readings. Never guess a value.")
QUESTION = os.environ.get("QUESTION") or (
            "why is the bill for connection 4471 so high between "
            "2026-01-01 and 2026-06-30, and can we check the meter?")


def call(model, messages, tools=None, schema=None):
    """One request to the model gateway. Returns the model's message."""
    body = {"model": model, "messages": messages, "temperature": 0}
    if tools:
        body["tools"] = tools
    if schema:
        body["response_format"] = {
            "type": "json_schema",
            "json_schema": {"name": "answer", "schema": schema,
                            "strict": True},
        }
    reply = requests.post(GATEWAY, headers=HEADERS, json=body, timeout=300).json()
    if "choices" not in reply:
        raise RuntimeError("the gateway refused the request: "
                           + json.dumps(reply.get("error", reply))[:400])
    return reply["choices"][0]["message"]


def run(model):
    """The harness: ask, run the tool call the model suggests, ask again with the readings."""
    messages = [{"role": "system", "content": INSTRUCTIONS},
                {"role": "user", "content": QUESTION}]
    first = call(model, messages, tools=[TOOL])
    if not first.get("tool_calls"):
        raise RuntimeError("the model answered in plain text instead of calling the tool: "
                           + str(first.get("content"))[:200])
    tool_call = first["tool_calls"][0]
    args = json.loads(tool_call["function"]["arguments"])
    # Your code calls the readings API. The model never sees this address.
    readings = requests.get("https://mdm.aquaflux.internal/readings",
                            params=args, timeout=10).json()
    messages += [first, {"role": "tool", "tool_call_id": tool_call["id"],
                         "content": json.dumps(readings)}]
    final = call(model, messages, schema=ANSWER_SCHEMA)
    return {"tool_call": args, "answer": json.loads(final["content"]),
            "readings": readings}


def checks(result, question_connection="4471"):
    """Every check is one named True or False.

    `result` holds three things: result["tool_call"] (the arguments the model chose:
    connection_id, from, to), result["answer"] (the final JSON answer) and result["readings"]
    (what the readings API returned for that tool call).
    """
    out = {}
    out["schema_valid"] = set(result["answer"]) == set(ANSWER_SCHEMA["properties"])
    # YOUR TURN 2: add a check that compares the connection in the tool call with
    # `question_connection`, and at least one more deterministic check of your own.
    return out


# What a run uses. The lab portal sets these; on their own they default to both models, three
# runs each, and connection 4471.
MODELS = [m for m in (os.environ.get("MODELS") or "aquaflux-default,aquaflux-alt").split(",") if m]
RUNS = int(os.environ.get("RUNS") or 3)
CONNECTION = os.environ.get("CONNECTION") or "4471"

if __name__ == "__main__":
    for model in MODELS:
        for i in range(RUNS):
            print(f"{model}  run {i + 1} of {RUNS}", flush=True)
            try:
                r = run(model)
            except Exception as error:  # noqa: BLE001
                print(f"  ERROR      {error}\n", flush=True)
                continue
            print(f"  tool call  {json.dumps(r['tool_call'])}")
            print(f"  checks     {checks(r, CONNECTION)}")
            print(f"  answer     {json.dumps(r['answer'])}\n", flush=True)
