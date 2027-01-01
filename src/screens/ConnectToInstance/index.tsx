import useRedirect from "@/hooks/useRedirect";
import { useEffect, useState } from "react";
import { useRoute } from "@react-navigation/native";
import uiStore from "@/store/UIStore";
import PrimeExternal from "@/utils/PrimeExternal";

import { MainView } from "./Main";
import { VerifyView } from "./Verify";
import { ImportView } from "./Import";

const PAGES = {
  start: (props: any) => <MainView {...props} />,
  verify: (props: any) => <VerifyView {...props} />,
  import: (props: any) => <ImportView {...props} />,
};
export type IWorkspacePageKey = keyof typeof PAGES;

export interface IExternalConnection {
  token: string;
  connectionUrl: string;
  platform: 'server' | 'desktop';
}

export default function ConnectToInstance() {
  useRedirect();
  const route = useRoute();
  const [page, setPage] = useState<{ key: IWorkspacePageKey, params: object }>({ key: 'start', params: {} });

  useEffect(() => {
    async function getPage() {
      // A new pairing (scanned code or deep link) wins over a connection left over from an earlier import.
      const params = (route?.params ?? {}) as { page?: IWorkspacePageKey, connectionUrl?: string, registrationToken?: string };
      if (params.page === 'verify' && params.connectionUrl && params.registrationToken) {
        await uiStore.removeFromStorage('current_prime_external_connection');
        setPage({ key: 'verify', params });
        return;
      }
      const externalConnection = await uiStore.getFromStorage('current_prime_external_connection', null) as IExternalConnection | null;
      if (externalConnection) {
        setPage({ key: 'import', params: { ...route?.params ?? {}, connectionUrl: externalConnection.connectionUrl, deviceToken: externalConnection.token } });
      } else {
        setPage({ key: (route?.params as any)?.page ?? 'start', params: route?.params ?? {} });
      }
    }
    getPage();
  }, [route?.params]);

  const Page = PAGES[page.key as keyof typeof PAGES];
  return <Page params={page.params} />;
}

/**
 * Unregister a connection from the Prime instance
 * - Removes the connection from the local storage + the current connection
 * - Sends a command to the Prime instance to unregister the device (blindly)
 */
export async function unregisterConnection(connection: IExternalConnection): Promise<IExternalConnection[]> {
  const connections = await uiStore.getFromStorage('prime_external_connections', []) as IExternalConnection[];
  const newConnections = connections.filter((c) => c.token !== connection.token);
  await uiStore.removeFromStorage('current_prime_external_connection');
  await uiStore.setToStorage('prime_external_connections', newConnections);
  try { await (new PrimeExternal(connection.connectionUrl, connection.token)).sendCommand('unregister-device'); } catch { }
  return newConnections;
}