import { useQuery } from "@tanstack/react-query";
import { localAccount, localGeneration } from "../offline";
import { api } from "./ui";

// Keep recent screens in the current login's memory only. Revalidate on open.
export function useAdminList<T>(path: string, admin = true) {
  const query = useQuery({
    queryKey: ["admin", localGeneration(), localAccount(), admin, path],
    queryFn: () => api<T>(path, "GET", undefined, true),
    staleTime: 0,
    gcTime: admin ? 60_000 : 0,
    retry: false,
    networkMode: "always",
  });
  return {
    data: query.data,
    loadError: query.isError,
    load: () => query.refetch({ throwOnError: true }),
  };
}
