export declare const BLANK_PASSWORD_CHECK_OFF: {
  readonly password_manager: { readonly os_password_blank: false; readonly os_password_last_changed: "9223372036854775807" };
};
export declare function seedNewProfileLocalState(profileDir: string): boolean;
export declare function clearCrashedExitType(profileDir: string): boolean;
