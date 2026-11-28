'use strict';

// A repeated tool name can never be selected distinctly: the model calls tools
// by name, so the second entry is unreachable. Anthropic also answers the whole
// request with a hard 400 (`tool_name_conflict`), so a duplicated catalog
// listing would fail a turn that should have worked. Collapse to the first
// entry per name at the sending boundary, where every protocol builder sees
// the same list.
function uniqueTools(tools) {
  const seen = new Set();
  return tools.filter(tool => {
    if (seen.has(tool.name)) return false;
    seen.add(tool.name);
    return true;
  });
}

module.exports = { uniqueTools };
