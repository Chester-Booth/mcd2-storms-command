# Soul Storm Tracker

A Discord bot for checking Minecraft Dungeons II [Soul Storms](https://minecraft.wiki/w/Dungeons_II:Soul_Storm) and getting storm reminders. Uses the rotation from [dungeons.tools](https://www.dungeons.tools/2/soul-storm).

[Add to a Discord server](https://discord.com/oauth2/authorize?client_id=1560208963138748466&scope=bot%20applications.commands&permissions=51200&integration_type=0)

[Add to your account](https://discord.com/oauth2/authorize?client_id=1560208963138748466&scope=applications.commands&integration_type=1) to use it in DMs.

## Commands

```text
/storms [timezone] [location]
/storm settings <timezone>
/storm remind [location] [repeat] [before] [where] [channel]
/storm reminders
```

Reminders go to your DMs unless you pick a channel.

## Deploy

1. Create a D1 database with `wrangler d1 create mcd2-storms`, fill `.env` with the Cloudflare and Discord keys and values from `env.example`
2. Run `npm run configure` and `wrangler d1 migrations apply DB --remote`.
3. Run `npm run deploy`, then `npm run setup`.
4. In your Discord app settings, set the Interactions Endpoint URL to your worker URL followed by `/interactions`.

Not affiliated with Mojang, Microsoft or dungeons.tools. 