import React, { createContext, useContext, useMemo, useState } from "react";
import { rpc } from "./api";

const KEY = "awb_admin_token";

type AuthCtx = {
  token: string | null;
  setToken: (t: string | null) => void;
  login: (t: string) => Promise<void>;
  logout: () => void;
};

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [token, setTokenState] = useState<string | null>(() => sessionStorage.getItem(KEY));

  const setToken = (t: string | null) => {
    if (t) sessionStorage.setItem(KEY, t);
    else sessionStorage.removeItem(KEY);
    setTokenState(t);
  };

  const value = useMemo<AuthCtx>(
    () => ({
      token,
      setToken,
      async login(t: string) {
        const res = await rpc(t, "whoami", {});
        if (res.kind !== "admin") throw new Error("需要 admin token");
        setToken(t.trim());
      },
      logout() {
        setToken(null);
      },
    }),
    [token]
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const v = useContext(Ctx);
  if (!v) throw new Error("AuthProvider missing");
  return v;
}
