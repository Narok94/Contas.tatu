import type { IncomingMessage, ServerResponse } from 'node:http';
import { chatHandler } from '../../server/chat/api.js';
import { createMcpHandler, isMcpPath } from '../../server/mcp/api.js';

const confirmChat = chatHandler(true);
const handleMcp = createMcpHandler();

export default function confirm(request: IncomingMessage & { body?: unknown }, response: ServerResponse) {
  // Share this Vercel function with the MCP routes to stay within the project's limit.
  return (isMcpPath(request.url) ? handleMcp : confirmChat)(request, response);
}
