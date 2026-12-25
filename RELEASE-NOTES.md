# Wat is nieuw in claude-chat

Alleen nieuwe functies en zichtbare wijzigingen, geen bugfixes of interne zaken. Nieuwste bovenaan.
Formaat: kop `## JJJJ-MM-DD`, daaronder per item `- **Titel** — 1-2 zinnen: wat het is en hoe je het gebruikt.`
Voor elke nieuwe functie komt hier een regel (bron voor Instellingen > Wat is nieuw; backend/src/routes/releaseNotes.ts).

## 2026-12-24

- **Overzichtskaart** - agents kunnen een overzicht tonen (bijv. uren per klant) met totalen, akkoord en aanpassen per groep, Alles akkoord en vragen. Tabellen in antwoorden lopen niet meer scheef.

## 2026-12-23
- **Lege gesprekken verdwijnen vanzelf** — Een gesprek waarin je nooit iets hebt gestuurd wordt gewist zodra je het verlaat; wat er nog zou blijven staan, ruimt de app elk uur op.
- **Admin-chat met pushmeldingen en ongelezen** — Zet de bel in de Admin-chat aan: dan krijg je pushmeldingen, telt de chat als ongelezen (bolletje op het app-icoon, teller bij Admin-chat) en opent een tik op de melding direct het bericht.

## 2026-12-19
- **Chattitel zelf wijzigen** — Kies Naam wijzigen in het chatmenu of klik op de titel in de chatkop. Een eigen titel blijft staan; laat je hem leeg, dan kiest Claude weer zelf een titel.
- **Titel groeit mee** — Verschuift het onderwerp van een gesprek, dan past Claude de automatische titel na 3, 8 en 20 uitwisselingen aan.

## 2026-12-18
- **Zoeken in teamleden-geheugen** — In een Teamgesprek zoekt Claude bij klant- en afspraakvragen ook in de geheugens van de andere teamleden, maar alleen in feiten met een team- of klanttopic (klant, project, afspraak, technisch). Persoonlijke feiten, voorkeuren en contacten blijven privé; bij elk resultaat staat van welk lid het komt.
- **Projectbijlagen automatisch gedeeld** — In een gedeeld project komen geüploade en door Claude opgeleverde bestanden automatisch in de projectmap (map bijlagen, vaste naam; een nieuwe versie schuift de oude naar bijlagen/versies). Alle leden en Claude in teamruns lezen ze daar, zonder opnieuw uploaden.
- **Team-leren** — Op Teams > Kennis staat een kaart Team-leren: een beheerder kan automatisch leren uit teamgesprekken aanzetten (standaard uit), en elk lid kan met "Uitbreiden uit mijn eigen chats" in eigen gesprekken zoeken op het teamonderwerp; wat gevonden wordt is daarna gedeelde teamkennis. Beheerders kunnen de laatste ronde terugdraaien.
- **Auditlog** — Onder Instellingen > Auditlog zie je wat AI-agents en gebruikers in externe systemen hebben gedaan. Filter op tijd, gebruiker, agent, systeem of risico, zoek in de tekst en tik een regel aan voor de details. In Beheer toont een tegel of het log gezond is.
- **Zelflerende agents** — Een agent kan vakkennis uit gesprekken en training bewaren (Gedeelde vakkennis) en gebruikt die in volgende runs.
- **Eigen agents in Teams-chats** — In een Teams-chat gebruik je ook je eigen agents en koppelingen (aan te zetten onder Instellingen > Mijn profiel); onder het antwoord staat wat er is gebruikt.
- **Ongelezen in Teams** — Ongelezen berichten in Teams-chats tellen nu op het Teams-icoon in plaats van op Chats.

## 2026-12-17
- **Naar SharePoint** — Bij een bestand dat Claude maakt kun je nu kiezen: Naar SharePoint. Je kiest site, bibliotheek en map en het bestand wordt geüpload met jouw Microsoft 365-koppeling; bestaat de naam al, dan kies je overschrijven of een nieuwe naam.

## 2026-12-16
- **Eigen agents eerst** — Claude zet je eigen agents altijd eerst in. Een agent die iemand anders met je deelt, wordt alleen gebruikt als je hem met @naam noemt, of als geen eigen agent die taak kan.
- **Backlog voor wijzigingswensen** — Vraag je Claude om een wijziging, nieuwe functie of bugfix aan de app of aan je agent, dan komt dat op de backlog in plaats van direct gebouwd te worden. Je volgt de stand van zaken onder Instellingen > Account > Mijn wensen; admins beheren de lijst onder Instellingen > Beheer > Backlog.

## 2026-12-15
- **Antwoordstijl** — Kies zelf hoe lang en direct Claude antwoordt: Instellingen > Mijn Claude > Antwoordstijl, met knoppen Standaard, Kort en direct en Uitgebreid. Het geldt ook voor je agents; je kunt het Claude ook gewoon vragen ("antwoord voortaan korter").

## 2026-12-11
- **Inloggen duurt 8 uur** — Een login is overal maximaal 8 uur geldig; de optie 'Onthouden' (90 dagen) is van het inlogscherm verdwenen. Na 8 uur log je opnieuw in.

## 2026-12-09
- **Meerdere keuzekaarten tegelijk beantwoorden** — Staan er in één antwoord meerdere keuzekaarten, dan selecteert een klik alleen nog. Met de knop Verstuur alle antwoorden stuur je alle keuzes in één bericht; bij één kaart werkt alles zoals voorheen.
