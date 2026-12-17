// 只限制 Android 群聊测试包。窗口宽度、触摸屏和浏览器标识都不决定通话能力。
export const androidChat = import.meta.env.MODE === 'android-chat';
