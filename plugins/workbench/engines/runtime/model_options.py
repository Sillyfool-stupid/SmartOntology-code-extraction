"""Translate validated model budgets at the point where a request is sent."""

import json


def resolve(profile, phase):
    return profile.get("budget", {}) | profile.get("stages", {}).get(phase, {})


def rough_tokens(value):
    # Conservative fallback for mixed Chinese/ASCII content. Provider usage
    # takes precedence when available, especially for image and tool messages.
    if not isinstance(value, str):
        value = json.dumps(value, ensure_ascii=False)
    return (
        sum(1 for c in value if ord(c) > 127)
        + (sum(1 for c in value if ord(c) < 128) + 1) // 2
        + 16
    )


def request_options(config, *, remaining=None):
    result = {}
    effort = config.get("effort", "default")
    protocol = config.get("protocol", "openai")
    if effort != "default":
        if protocol in ("qwen", "qwen-vllm"):
            result["chat_template_kwargs"] = {"enable_thinking": effort != "off"}
        elif protocol == "qwen-cloud":
            result["enable_thinking"] = effort != "off"
        if effort != "off" or protocol == "openai":
            result["reasoning_effort"] = "none" if effort == "off" else effort
    output = config.get("output_tokens")
    if remaining is not None:
        output = min(output, remaining) if output is not None else remaining
    if output is not None:
        if output < 1:
            raise ValueError("阶段累计输出 token 预算已耗尽")
        result[
            config.get(
                "length_field",
                "max_tokens"
                if protocol.startswith("qwen")
                else "max_completion_tokens",
            )
        ] = output
    if config.get("thinking_tokens") and effort != "off" and output and output > 1:
        result["thinking_token_budget"] = min(config["thinking_tokens"], output - 1)
    return result
