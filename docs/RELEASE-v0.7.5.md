## Workspace IDE connection domains

- Choose a hostname attached to your application under **Workspace IDE → IDE connection domain**. The panel launches code-server at the saved hostname.
- To use standard HTTPS on a dedicated CDN hostname, enable **Use standard HTTPS at the CDN** and forward traffic to the origin on HTTPS port 8443. Preserve the hostname, allow WebSockets, and bypass CDN caching.
- Saving the address updates IDE routing without restarting code-server. Existing workspaces default to automatic domain selection.
