// The inline-message contract shared by local and hosted MCP. Files stay local.
export const CHAT_TEXT_PROPERTIES = {
  to: { type: 'string', description: 'Recipient name, canonical fleet ID, or agent-set expression using |, &, ! and parentheses. Required for a new message.' },
  message: { type: 'string', description: 'Message text.' },
  max_recipients: { type: 'number', description: 'Abort when the resolved recipient count exceeds this limit. Default 5.' },
  amend_id: { type: 'number', description: 'Amend a message sent by this identity, preserving its original recipients. Restricted to fixing broken compilation, broken KaTeX/markdown syntax, or broken links/references before the message is read — never rewrite substantive prose, numbers, schedules, or proposals in place. Omit to send a new message.' },
  reply_to: { type: 'integer', minimum: 1, description: 'Optional readable canonical message reference for context. Does not choose recipients or grant access; to is still required for a new message.' },
  request_id: { type: 'string', minLength: 1, maxLength: 100, pattern: '^[a-zA-Z0-9_-]+$', description: 'Optional stable send/retry identifier. Reuse it and identical arguments after an uncertain result. Conflicting reuse is refused; choose a new ID for new content.' },
}

export const ROSTER_PROPERTIES = {
  filter: { type: 'string', description: 'Agent-set expression: names, IDs, labels, runtime states or model selectors combined with |, &, ! and parentheses.' },
  limit: { type: 'number', description: 'Maximum rows, default 50, maximum 500. A limited page is not the whole roster; narrow the filter or increase limit.' },
}
