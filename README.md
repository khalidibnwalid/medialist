<div align="center">
    <img
        src="./docs/assets/logo_with_bg.svg"
        width="120"
        height="120"
    >
    <h1 style="font-weight: 700"> MediaList</h1>
    <p>
        MediaList is a self-hosted home for collectors and enthusiasts, where every item page is fully customizable to create the perfect media collection.
    </p>
</div>

<div>
    <img
        src="./docs/assets/items.webp"
        width="100%"
    />
    <img
        src="./docs/assets/item_page.webp"
        width="24%"
    />
     <img
        src="./docs/assets/headers.webp"
        width="24%"
    />
     <img
        src="./docs/assets/fields.webp"
        width="24%"
    />
     <img
        src="./docs/assets/lists.webp"
        width="24%"
    />
</div>

## Installation

You can install it directly from Docker by running:

```bash
docker run --name medialist -p 3000:3000 -e PORT=3000 -e DATABASE_PATH=db/sqlite.db -v medialist:/app/public/users -v medialist:/app/db khalidibnwalid/medialist
```

For more details, see [Installation Guide](https://github.com/khalidibnwalid/medialist/wiki/Installation)

## MCP Server (AI assistants)

MediaList includes an [MCP](https://modelcontextprotocol.io) server, so assistants like Claude can browse and edit your library: search items, create items with tags and fields, add posters and gallery images from a URL, view images, manage tags, and trash/restore.

Add it as a remote (Streamable HTTP) server with the URL:

```
https://<your-medialist-address>/api/mcp
```

When you add it, the client opens a MediaList page where you log in and click **Allow** (OAuth 2.1 with PKCE, no token to copy). Each connected client shows up in your sessions on the user page; ending the session revokes its access.

- Claude Desktop / claude.ai: Settings → Connectors → Add custom connector.
- Claude Code: `claude mcp add --transport http medialist https://<your-medialist-address>/api/mcp`

Clients without OAuth support can send a session token instead (`Authorization: Bearer <token>`). Get one with:

```bash
curl -X POST https://<your-medialist-address>/api/sessions -H 'X-Auth-Mode: token' -d '{"username":"...","password":"..."}'
```

Notes:
- Set `PUBLIC_URL` when MediaList is behind a reverse proxy, so OAuth redirects and image links use the public address.
- The OAuth sign-in needs a URL the client can reach. claude.ai connects from the internet, so a LAN-only server works only with local clients (Claude Desktop, Claude Code).
- Images are downloaded by the server. Private and LAN addresses are blocked unless `MCP_ALLOW_PRIVATE_URLS=true`.

## Data

Please keep a backup of your data before upgrading, as some migrations might escape my sight.
Just copy the `db` folder or the database file.

## Contribution

Consider supporting the project by starring the repository!
You can contribute by reporting bugs or suggesting new features through issues.

If you're a developer looking to get involved, check out the [Contributing Guide](./docs/CONTRIBUTING.md).
