import { useEffect, useRef } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { 
  getGetBotStatusQueryKey, 
  getGetMarketsQueryKey, 
  getGetTradesQueryKey, 
  getGetBotLogsQueryKey, 
  getGetAnalysisQueryKey 
} from '@workspace/api-client-react';

export function useTradingWebSocket() {
  const queryClient = useQueryClient();
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}/api/ws`;
    
    let reconnectTimeout: number;

    const connect = () => {
      const ws = new WebSocket(wsUrl);
      wsRef.current = ws;

      ws.onmessage = (event) => {
        try {
          const { type, data } = JSON.parse(event.data);

          if (type === 'status') {
            queryClient.setQueryData(getGetBotStatusQueryKey(), data);
          } else if (type === 'markets') {
            queryClient.setQueryData(getGetMarketsQueryKey(), data);
          } else if (type === 'trade') {
            // Invalidate to fetch full trade data to be safe, 
            // but we could also optimistically prepend if data shape matched perfectly
            queryClient.invalidateQueries({ queryKey: getGetTradesQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetBotLogsQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetBotStatusQueryKey() });
            queryClient.invalidateQueries({ queryKey: getGetPositionsQueryKey() });
          } else if (type === 'analysis') {
            queryClient.invalidateQueries({ queryKey: getGetAnalysisQueryKey() });
          }
        } catch (e) {
          console.error("Failed to parse WS message", e);
        }
      };

      ws.onclose = () => {
        // Reconnect after 2 seconds
        reconnectTimeout = window.setTimeout(connect, 2000);
      };
    };

    connect();

    return () => {
      clearTimeout(reconnectTimeout);
      if (wsRef.current) {
        wsRef.current.close();
      }
    };
  }, [queryClient]);
}

// A dummy getGetPositionsQueryKey since it's missing in the exports list of use-trading-ws, 
// but actually the API client exports it. Let's make sure it's accessible:
import { getGetPositionsQueryKey } from '@workspace/api-client-react';
