-- Browser risk tiers: the border says how exposed a Chromium window is.
-- Installed by multi-agents-browser scripts/install/omega-tiers.sh; edit it there.
--
--   gray   ma-browser-gray     ma-browser isolated start     throwaway temp profile, no logins, random loopback port
--   green  chromium-plain      ~/.local/bin/chromium-plain   main "Work" profile, no port, only people use it
--   yellow chromium-magpie     ~/.local/bin/chromium-magpie  own profile, Magpie Browser extension (agents)
--   orange ma-browser-orange   ~/.local/bin/chromium-ma      ma-browser's own login profile, CDP on loopback only
--
-- The red tier (Work profile with CDP on 19825) is retired: no agent reaches
-- the Work profile any more. Logins agents need (Lingxing, Jindian ERP) live
-- in the orange browser, and only there; Slack and DingTalk docs stay in Work.
--
-- A Chromium window with none of these classes keeps the theme's border: it
-- was started some other way (e.g. a web app), so check before trusting it.

local tiers = {
  {
    class = "ma-browser-gray",
    size = 2,
    active = { "rgba(a1a1aaff)", "rgba(71717aff)" },
    inactive = "rgba(52525bcc)",
  },
  {
    class = "chromium-plain", -- green
    size = 3,
    active = { "rgba(4ade80ff)", "rgba(16a34aff)" },
    inactive = "rgba(166534cc)",
  },
  {
    class = "chromium-magpie", -- yellow
    size = 4,
    active = { "rgba(ffd60aff)", "rgba(f59e0bff)" },
    inactive = "rgba(8a6d00cc)",
  },
  {
    class = "ma-browser-orange",
    size = 5,
    active = { "rgba(fb923cff)", "rgba(ea580cff)" },
    inactive = "rgba(9a3412cc)",
  },
}

for _, tier in ipairs(tiers) do
  local class = "^" .. tier.class .. "$"
  o.window({ class = class, focus = true }, {
    border_color = { colors = tier.active, angle = 45 },
    border_size = tier.size,
  })
  o.window({ class = class, focus = false }, {
    border_color = tier.inactive,
    border_size = tier.size,
  })
end
