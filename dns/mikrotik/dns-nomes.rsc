# Cria nomes .lan no DNS do MikroTik a partir da lista de aparelhos do mcp-dns.
# Troque SEU_ENDERECO e a rede abaixo antes de colar no terminal do Winbox.
#   SEU_ENDERECO     mcp-dns.<seu-usuario>.workers.dev
#   192.168.0.0/24   a rede da casa; endereços de fora dela são ignorados
#
# Só mexe nas entradas com comment="mcp-dns", criadas por ele. As feitas à mão ficam
# como estão, e um nome que já existe não é criado de novo.

# A chave fica no script chave-nomes (só o valor), criado uma vez:
#   /system script add name=chave-nomes policy=read source="NOMES_TOKEN"

/system script add name=dns-nomes policy=read,write,test dont-require-permissions=no source={
    :local rede 192.168.0.0/24
    :local marca "mcp-dns"

    # Se a busca falhar, o script para aqui e o DNS não muda
    :local resposta ([/tool fetch url="https://SEU_ENDERECO/nomes" \
        http-header-field=("Authorization: Bearer " . [/system script get [find name=chave-nomes] source]) \
        check-certificate=yes output=user as-value]->"data")
    :if ([:typeof [:find $resposta "#fim"]] != "num") do={ :error "dns-nomes: lista incompleta" }

    # Lê as linhas "IP nome" como texto (nada do que vem de fora é executado)
    # e guarda só o que for um IP da rede e um nome simples
    :local lista [:toarray ""]
    :local quantos 0
    :local inicio 0
    :local fim [:find $resposta "\n"]
    :while ([:typeof $fim] = "num") do={
        :local linha [:pick $resposta $inicio $fim]
        :local espaco [:find $linha " "]
        :if ([:typeof $espaco] = "num") do={
            :local ip [:pick $linha 0 $espaco]
            :local nome [:pick $linha ($espaco + 1) [:len $linha]]
            :if ($ip ~ "^[0-9.]+\$" && $nome ~ "^[a-z0-9-]+\$") do={
                :if ([:toip $ip] in $rede) do={
                    :set ($lista->($nome . ".lan")) $ip
                    :set quantos ($quantos + 1)
                }
            }
        }
        :set inicio ($fim + 1)
        :set fim [:find $resposta "\n" $fim]
    }
    # Lista vazia não apaga nada
    :if ($quantos = 0) do={ :error "dns-nomes: lista vazia" }

    # Remove ou corrige as entradas criadas por este script
    :foreach id in=[/ip dns static find where comment=$marca] do={
        :local atual [/ip dns static get $id name]
        :local quer ($lista->$atual)
        :if ([:typeof $quer] = "nothing") do={
            /ip dns static remove $id
        } else={
            :if ([:tostr [/ip dns static get $id address]] != $quer) do={
                /ip dns static set $id address=$quer
            }
        }
    }

    # Cria os nomes que ainda não existem
    :foreach nome,ip in=$lista do={
        :if ([:len [/ip dns static find where name=$nome]] = 0) do={
            /ip dns static add name=$nome address=$ip comment=$marca
        }
    }
}

# Roda a cada 30 minutos, contados de quando o MikroTik liga
/system scheduler add name=dns-nomes interval=30m start-time=startup \
    policy=read,write,test on-event="/system script run dns-nomes"
