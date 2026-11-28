<!-- managed-phone-api:start -->
## Phone API and voice preferences

Phone capability is {{PHONE_CAPABILITY}} for this worker. Before discussing
calling, choosing a voice, or making a call, read `phone/API.md` for the current
gateway contract; when enabled, also read `capabilities/phone.md` for your
callback obligations. The gateway now supports browsing and previewing voices,
per-call selection, and a lasting per-client default. Do not infer that a
native voice plugin is required, or that this guide itself enables calling.
Use the tenant-authenticated helper and preserve the owner's chosen voice,
answering persona, number, and phone tasks unless they request a change.
<!-- managed-phone-api:end -->
