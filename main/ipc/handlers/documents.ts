import { ChannelRegistry, IpcHandlerError, type HandlerContext } from '../registry';
import { object } from '../../services/service-types';
import { DocumentService, type DocumentOptions } from '../../services/documents';

export function registerDocumentHandlers(registry: ChannelRegistry, options: DocumentOptions): DocumentService {
  const documents = new DocumentService(options);
  const scoped = (context: HandlerContext) => {
    const payload = object(context.args[0]);
    if (context.role === 'mobile' && (typeof payload.sessionId !== 'string' || !payload.sessionId)) throw new IpcHandlerError('BAD_REQUEST', 'A conversation is required for remote Spec documents');
    return payload;
  };
  registry.registerAll({
    'memory:read-file': context => documents.readMemory(object(context.args[0])),
    'memory:open-window': context => documents.openMemory(object(context.args[0])),
    'memory:reveal': () => documents.revealMemory(),
    'spec:read-doc': context => documents.readSpec(scoped(context), context.assertCurrent),
    'spec:open-doc': context => documents.openSpec(scoped(context), context.assertCurrent, context.role === 'mobile'),
    'spec:save-doc': context => documents.saveSpec(scoped(context), context.assertCurrent),
    'spec:capabilities': () => ({ scopedRead: !!options.specScope, scopedWrite: !!options.specScope, remotePresentation: true }),
  }, 'documents');
  return documents;
}
