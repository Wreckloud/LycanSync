// 头像、昵称与音量按账号保存。控制授权、远端轨道和标注必须保留完整连接身份。
export function accountIdentity(identity: string) {
  return identity.replace(/^(user-[\da-f-]{36}):[\da-f-]{36}$/i, '$1');
}
