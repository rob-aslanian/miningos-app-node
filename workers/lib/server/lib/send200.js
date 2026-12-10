'use strict'

// Returns the reply so an async handler waits for a streamed body; Fastify
// otherwise ends a stream response empty once the handler resolves.
function send200 (rep, data) {
  return rep.status(200).send(data)
}

module.exports = {
  send200
}
