#!/bin/sh
# Configure the hosted model, then start the gateway.
#
# The participant's key arrives in labs/stack/.env, written by the lab portal. Until it is there
# the gateway still starts, so the stack comes up in one go, and every model call is refused
# upstream with an authentication error. The portal reads /tmp/aquaflux-provider to say which.
#
# Two dialects hide behind one product name. A classic Azure OpenAI resource at *.openai.azure.com
# and Azure API Management at *.azure-api.net put the deployment in the URL, authenticate with an
# `api-key` header and need an api-version. Any other endpoint is taken as plain OpenAI: model in
# the body, bearer token. The endpoint decides, so nobody has to.

set -eu

: "${AZURE_API_BASE:=https://apim-hi-dev-swc-001.azure-api.net/aiacademy}"
: "${AZURE_API_VERSION:=2024-10-21}"
: "${AQUAFLUX_AZURE_DEPLOYMENT:=DeepSeek-V4-Flash}"
: "${AQUAFLUX_AZURE_EMBED_DEPLOYMENT:=aiacademy-embed}"

if [ -z "${AZURE_API_KEY:-}" ]; then
  AZURE_API_KEY=missing
  RUNTIME_DESCRIPTION="no key yet"
  echo "model gateway: no key yet. Paste yours in the lab portal."
else
  RUNTIME_DESCRIPTION="the hosted model ($AZURE_API_BASE, deployment $AQUAFLUX_AZURE_DEPLOYMENT)"
  echo "model gateway: using $RUNTIME_DESCRIPTION."
fi

case "$AZURE_API_BASE" in
  *.openai.azure.com*|*.azure-api.net*)
    DIALECT=azure
    # The classic dialect appends /openai/deployments/... itself, so take the address with or
    # without a trailing /openai.
    AZURE_API_BASE="${AZURE_API_BASE%/}"
    AZURE_API_BASE="${AZURE_API_BASE%/openai}" ;;
  *)
    DIALECT=hosted ;;
esac
export AZURE_API_BASE AZURE_API_KEY AZURE_API_VERSION

CONFIG=/tmp/config.yaml
cat "/etc/litellm/models.$DIALECT.yaml" "/etc/litellm/embed.$DIALECT.yaml" /etc/litellm/config.yaml \
  | sed -e "s|AQUAFLUX_AZURE_EMBED_DEPLOYMENT|$AQUAFLUX_AZURE_EMBED_DEPLOYMENT|g" \
        -e "s|AQUAFLUX_AZURE_DEPLOYMENT|$AQUAFLUX_AZURE_DEPLOYMENT|g" \
  > "$CONFIG"

echo "model gateway: serving aquaflux-default, aquaflux-alt, aquaflux-assistant and aquaflux-embed."
printf '%s\n' "$RUNTIME_DESCRIPTION" > /tmp/aquaflux-provider
printf '%s\n' "the hosted embedding model ($AQUAFLUX_AZURE_EMBED_DEPLOYMENT)" > /tmp/aquaflux-embedding

exec litellm --config "$CONFIG" --host 0.0.0.0 --port 4000
