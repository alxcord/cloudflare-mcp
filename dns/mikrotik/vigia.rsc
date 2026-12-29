# Vigia aparelhos da rede: registra quando ligam e desligam, conferindo a cada 1 minuto.
# A lista vem do Worker (ferramenta salvar_vigiados) e fica em flash/vigiados.txt.
# Usa ARP ping, que responde mesmo com o firewall do computador bloqueando ping.
# Troque SEU_ENDERECO e a interface antes de colar no terminal do Winbox.
#   SEU_ENDERECO     mcp-dns.<seu-usuario>.workers.dev
# A chave fica no script chave-nomes (só o valor), criado uma vez:
#   /system script add name=chave-nomes policy=read source="NOMES_TOKEN"
# A chave fica no script chave-ingest (só o valor), criado uma vez:
#   /system script add name=chave-ingest policy=read source="INGEST_TOKEN"

# A hora precisa estar certa depois de reiniciar (o aparelho não tem bateria de relógio)
/system ntp client set enabled=yes
:do { /system ntp client servers add address=a.st1.ntp.br } on-error={}

/system script add name=vigia policy=ftp,read,write,test dont-require-permissions=no source={
    # Estado guardado na memória entre uma execução e outra, por nome de aparelho
    :global vigiaVolta
    :global vigiaLigado
    :global vigiaVisto
    :global vigiaFalhas
    :global vigiaPendente

    :local porta "ether1"
    :local lista "flash/vigiados.txt"
    :local servidor "https://SEU_ENDERECO"

    # Não deixa duas execuções ao mesmo tempo
    :if ([:len [/system script job find where script="vigia"]] > 1) do={ :error "vigia: ja em execucao" }

    # Busca a lista na primeira execução e depois a cada 30
    :if ([:typeof $vigiaVolta] != "num") do={
        :set vigiaVolta 0
        :set vigiaLigado ({})
        :set vigiaVisto ({})
        :set vigiaFalhas ({})
        :set vigiaPendente ({})
    }
    :if ($vigiaVolta % 30 = 0) do={
        :do {
            :local nova ([/tool fetch url=($servidor . "/vigiados") check-certificate=yes output=user as-value \
                http-header-field=("Authorization: Bearer " . [/system script get [find name=chave-nomes] source])]->"data")
            # Só grava resposta inteira e diferente, para poupar a flash
            :if ([:typeof [:find $nova "#fim"]] = "num") do={
                :if ([:len [/file find name=$lista]] = 0) do={
                    /file add name=$lista contents=""
                    :delay 1s
                }
                :if ([/file get $lista contents] != $nova) do={ /file set $lista contents=$nova }
            }
        } on-error={
            :log warning "vigia: falha ao buscar a lista"
        }
    }
    :set vigiaVolta ($vigiaVolta + 1)

    # Sem hora sincronizada não registra, para não gravar data errada
    :if ([/system ntp client get status] != "synchronized") do={ :error "vigia: sem hora certa" }
    :if ([:len [/file find name=$lista]] = 0) do={ :error "vigia: sem lista" }
    :local agora ([/system clock get date] . " " . [/system clock get time])

    :foreach linha in=[:deserialize from=dsv delimiter="," options=dsv.plain value=[/file get $lista contents]] do={
        :local nome ($linha->0)
        # O nome vira nome de arquivo e parte do endereço: confere os caracteres
        :if ($nome ~ "^[a-z0-9-]+\$") do={
            :local arquivo ("flash/presenca-" . $nome . ".csv")
            :if ([:len [/file find name=$arquivo]] = 0) do={
                /file add name=$arquivo contents=""
                :delay 1s
            }
            :local historico [/file get $arquivo contents]

            # Depois de reiniciar o MikroTik, retoma o estado pela última linha do arquivo
            :if ([:typeof ($vigiaFalhas->$nome)] != "num") do={
                :local tam [:len $historico]
                :set ($vigiaLigado->$nome) ($tam > 7 && [:pick $historico ($tam - 7) $tam] = ",ligou\n")
                :set ($vigiaVisto->$nome) $agora
                :set ($vigiaFalhas->$nome) 0
                :set ($vigiaPendente->$nome) true
            }

            # Está ligado se qualquer um dos endereços (placas de rede) responder
            :local respostas 0
            :foreach ip in=[:pick $linha 2 [:len $linha]] do={
                # O ARP ping pode falhar através do mesh: nesse caso tenta o ping comum
                :local achou 0
                :do { :set achou [/ping [:tostr $ip] arp-ping=yes interface=$porta count=3] } on-error={}
                :if ($achou = 0) do={
                    :do { :set achou [/ping [:tostr $ip] count=3] } on-error={}
                }
                :set respostas ($respostas + $achou)
            }

            :local evento ""
            :if ($respostas > 0) do={
                :set ($vigiaFalhas->$nome) 0
                :set ($vigiaVisto->$nome) $agora
                :if (!($vigiaLigado->$nome)) do={
                    :set ($vigiaLigado->$nome) true
                    :set evento ($agora . ",ligou\n")
                }
            } else={
                :set ($vigiaFalhas->$nome) (($vigiaFalhas->$nome) + 1)
                # Só considera desligado após 3 minutos sem resposta; anota a última vez visto
                :if (($vigiaLigado->$nome) && ($vigiaFalhas->$nome) >= 3) do={
                    :set ($vigiaLigado->$nome) false
                    :set evento (($vigiaVisto->$nome) . ",desligou\n")
                }
            }

            # Grava na flash só quando o estado muda
            :if ([:len $evento] > 0) do={
                # Perto do limite de leitura do RouterOS, descarta a metade mais antiga
                :if ([:len $historico] > 50000) do={
                    :local corte [:find $historico "\n" 25000]
                    :set historico [:pick $historico ($corte + 1) [:len $historico]]
                }
                :set historico ($historico . $evento)
                /file set $arquivo contents=$historico
                :set ($vigiaPendente->$nome) true
            }

            # Envia o fim do histórico (cerca de um mês). Se falhar, tenta no minuto seguinte
            :local tam [:len $historico]
            :if (($vigiaPendente->$nome) && $tam > 0) do={
                :local inicio 0
                :if ($tam > 4000) do={ :set inicio ($tam - 4000) }
                :do {
                    /tool fetch url=($servidor . "/presenca\?pc=" . $nome) http-method=post \
                        http-header-field=("Authorization: Bearer " . [/system script get [find name=chave-ingest] source] . ",Content-Type: text/plain") \
                        http-data=[:pick $historico $inicio $tam] check-certificate=yes output=none
                    :set ($vigiaPendente->$nome) false
                } on-error={
                    :log warning "vigia: falha ao enviar"
                }
            }
        }
    }
}

# A permissão "policy" faz o RouterOS manter as variáveis globais entre execuções
/system scheduler add name=vigia interval=1m start-time=startup \
    policy=ftp,read,write,test,policy on-event="/system script run vigia"
