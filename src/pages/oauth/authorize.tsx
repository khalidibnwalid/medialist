import { useUser } from "@/components/providers/AuthProvider";
import httpClient from "@/utils/lib/httpClient";
import { Button, Card, CardBody, CardFooter, CardHeader, Divider, Spinner } from "@heroui/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import Head from "next/head";
import { useRouter } from "next/router";
import { useEffect } from "react";
import { BiCheckShield, BiErrorCircle } from "react-icons/bi";

interface AuthorizeInfo {
    client: { name: string }
    redirectUri: string
    redirectHost: string
    scope: string
    errorRedirect: string | null
}

/** /oauth/authorize - OAuth consent screen, MCP clients (e.g. Claude) send the user here when the server is added.
 * Logged out users get the login form first (AuthProvider) */
export default function AuthorizePage() {
    const router = useRouter()
    const { user } = useUser()

    const search = router.isReady
        ? new URLSearchParams(router.asPath.split('?')[1] ?? '').toString()
        : null

    const { data, isPending, isError, error } = useQuery<AuthorizeInfo>({
        queryKey: ['oauth-authorize', search],
        queryFn: () => httpClient().get(`oauth/authorize?${search}`),
        enabled: search !== null,
        retry: false,
        staleTime: Infinity,
    })

    // invalid request for a verified client: send the error back to it
    useEffect(() => {
        if (data?.errorRedirect) window.location.href = data.errorRedirect
    }, [data?.errorRedirect])

    const decide = useMutation({
        mutationFn: (approve: boolean) => httpClient().post('oauth/authorize', {
            ...Object.fromEntries(new URLSearchParams(search ?? '')),
            approve,
        }) as Promise<{ redirectTo: string }>,
        onSuccess: ({ redirectTo }) => { window.location.href = redirectTo },
    })

    return (
        <div className="flex min-h-[80vh] w-full items-center justify-center p-5">
            <Head>
                <title>MediaList - Authorize</title>
            </Head>
            <Card className="w-full max-w-md">
                {isPending || data?.errorRedirect ? (
                    <CardBody className="h-60 flex items-center justify-center"><Spinner /></CardBody>
                ) : isError || !data ? (
                    <CardBody className="h-60 flex flex-col items-center justify-center gap-y-3 text-danger text-center">
                        <BiErrorCircle className="text-4xl" />
                        <span>{error?.message || 'Invalid authorization request'}</span>
                    </CardBody>
                ) : (<>
                    <CardHeader className="flex flex-col items-center gap-y-2 pt-6">
                        <BiCheckShield className="text-5xl text-primary" />
                        <h1 className="text-xl text-center">
                            <b>{data.client.name}</b> wants to access your MediaList
                        </h1>
                        <p className="text-sm text-foreground-500">Signed in as <b>{user.username}</b></p>
                    </CardHeader>
                    <Divider />
                    <CardBody className="gap-y-2 text-sm">
                        <p>It will be able to:</p>
                        <ul className="list-disc ltr:pl-5 rtl:pr-5 space-y-1 text-foreground-600">
                            <li>Read your lists, items, tags, templates and images</li>
                            <li>Create and edit lists, items, tags and images</li>
                            <li>Move items and lists to the trash, and restore them</li>
                        </ul>
                        <p className="text-foreground-500 pt-2">
                            You&apos;ll be redirected to <code className="text-foreground">{data.redirectHost}</code>.
                            Revoke access at any time from your sessions in the user page.
                        </p>
                        {decide.isError && (
                            <span className="bg-danger/45 w-full text-center p-1 rounded-lg">{decide.error.message}</span>
                        )}
                    </CardBody>
                    <CardFooter className="gap-x-2">
                        <Button
                            className="flex-1"
                            variant="flat"
                            isDisabled={decide.isPending || decide.isSuccess}
                            onPress={() => decide.mutate(false)}
                        >
                            Deny
                        </Button>
                        <Button
                            className="flex-1 font-semibold"
                            color="primary"
                            isLoading={decide.isPending || decide.isSuccess}
                            onPress={() => decide.mutate(true)}
                        >
                            Allow
                        </Button>
                    </CardFooter>
                </>)}
            </Card>
        </div>
    )
}
