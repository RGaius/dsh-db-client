import type { ConfigFieldSchema } from '../../shared/types.ts'

/**
 * Shared schema fragments for built-in drivers. `when` predicates only test
 * truthiness of a single field so routes can serialize them to `whenField`
 * for client-side conditional rendering.
 */
export const SSL_FIELDS: ConfigFieldSchema[] = [
  { key: 'ssl', label: '启用 SSL', type: 'checkbox', section: '高级', advanced: true },
  { key: 'tlsRejectUnauthorized', label: '校验证书', type: 'checkbox', section: '高级', advanced: true, default: true, when: v => Boolean(v.ssl) },
  { key: 'sslCaFile', label: 'CA 证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslCertFile', label: '客户端证书路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
  { key: 'sslKeyFile', label: '客户端私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.ssl) },
]

export const SSH_FIELDS: ConfigFieldSchema[] = [
  { key: 'sshTunnel', label: '启用 SSH 隧道', type: 'checkbox', section: '高级', advanced: true },
  { key: 'sshHost', label: '跳板机地址', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPort', label: '跳板机端口', type: 'number', section: '高级', advanced: true, default: 22, when: v => Boolean(v.sshTunnel) },
  { key: 'sshUsername', label: '跳板机用户名', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshPassword', label: '跳板机密码', type: 'password', section: '高级', advanced: true, note: '加密存储，可留空改用私钥', when: v => Boolean(v.sshTunnel) },
  { key: 'sshPrivateKeyPath', label: '跳板机私钥路径', type: 'text', section: '高级', advanced: true, when: v => Boolean(v.sshTunnel) },
  { key: 'sshHostKeyFingerprint', label: '跳板机主机密钥指纹 (可选)', type: 'text', section: '高级', advanced: true, placeholder: 'SHA256:...', when: v => Boolean(v.sshTunnel) },
]


export const PASSWORD_NOTE = '加密存储，建连时自动解密 · 可填 env(VAR)'

export const NAME_FIELD: ConfigFieldSchema = { key: 'name', label: '连接名称', type: 'text', section: '基础', required: true }
export const HOST_FIELD: ConfigFieldSchema = { key: 'host', label: '主机', type: 'text', section: '基础', default: '127.0.0.1', required: true }
